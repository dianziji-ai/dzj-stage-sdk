/**
 * 舞台客户端：和外层网站之间的桥（postMessage），零依赖、不碰界面。
 * 舞台不连后端、没有凭证：网站把这一局的快照推进来（init / update），舞台有事就请网站去做（request / response）。
 * 只用这一层（Vue / 原生 JS / 自己管状态）就从 @dianziji/stage/client 引。消息格式见 protocol.ts、docs/bridge.md。
 */
import { isBridgeMessage, PROTOCOL, STAGE_TOOLS, type StageMethod, type StageTool, type ToSite } from './protocol'
import type { StageDrawModel, StageDrawing, StageErrorCode, StageFound, StageGallery, StageSave, StageSnapshot, StagePurchase, StageSpeech } from './types'

declare const __SDK_VERSION__: string | undefined
/** 握手时报给网站的 SDK 版本（排查用） */
const SDK_VERSION = typeof __SDK_VERSION__ === 'string' ? __SDK_VERSION__ : '0.4.0'
/** find 的区 id：只能是字母数字下划线横线（和网站、后端同一条规矩） */
const FIND_ZONE = /^[A-Za-z0-9_-]{1,64}$/

/** 等网站的第一份快照最多等多久：超时＝不在网站里打开（比如直接打开了 localhost） */
const READY_MS = 3000
/** 握手消息隔多久重发一次（网站可能还没开始听） */
const HELLO_EVERY_MS = 400
/** 一个请求等网站回多久 */
const REQUEST_MS = 15_000

/** 这些错误可以原样再试一次（连接 / 上游 / 忙 / 太快 / 维护）；能量、参数类的再试也没用 */
const RETRYABLE = new Set(['network', 'stream', 'busy', 'rate_limited', 'maintenance', 'error'])

/** 出错统一抛这个：message 是给玩家看的中文，code 给程序判断 */
export class StageError extends Error {
  readonly code: StageErrorCode
  /** rate_limited 时要等的秒数 */
  readonly retryAfter?: number

  constructor(code: StageErrorCode, message: string, retryAfter?: number) {
    super(message)
    this.name = 'StageError'
    this.code = code
    this.retryAfter = retryAfter
  }

  /** 原样再试一次有没有意义 */
  get retryable(): boolean {
    return RETRYABLE.has(this.code)
  }
}

/**
 * 客户端上发生的事（stage.on 订阅）：存好了、失败了。
 * 游戏不用管存档是谁改的（自己存的 / 玩家在本局面板改的），订阅一次就能跟着更新；提示组件（StageToaster）也靠它弹提示。
 */
/** 哪个操作：请网站做的那几件（StageMethod），或 turn＝游戏规则 onTurn 结算 */
export type StageOp = StageMethod | 'turn'
/** 谁存的：saver＝存档器自动存、manual＝手动保存、panel＝玩家在本局面板改的、app＝直接调 stage.save */
export type SaveSource = 'saver' | 'manual' | 'panel' | 'app'
export type StageEvent =
  /** 存档存好了 */
  | { type: 'save'; state: StageSave | null; source: SaveSource }
  /** 某个操作失败了（error.message 是给玩家看的中文） */
  | { type: 'error'; op: StageOp; error: StageError }

/** 快照变了：snap＝最新整份，changed＝这次变了哪几项（init 时是全部） */
export type SnapshotListener = (snap: StageSnapshot, changed: readonly (keyof StageSnapshot)[]) => void

/**
 * 发话的选项（0.6.0）。
 * zones：本轮分区白名单（区 id）。网站拼提示词时只拼这几个区的说明和骨架，其余区整段不拼、模型写不出来——
 *   舞台按玩家所在的场景 / 幕决定这一轮要哪些区（白天不写日记、情愫低不写心声、直播中只要直播区……），不用在提示词里绕。
 *   不传 / 传空＝全部区（和以前一样）。写错的 id 网站忽略；一个都对不上就按全部区走，不会把卡打哑。
 *   没写的区在舞台这边就是「没写」：hold 的区沿用上一轮，取数的函数返回空 / null，onTurn 里照常用 zoneNum / zoneText 安全取值。
 */
export type SendOptions = { zones?: readonly string[] }

export type StageClient = {
  /** 等网站给第一份快照（StageBoot 用）。不在网站里打开 / 网站没回 → StageError('unauthorized') */
  ready: () => Promise<StageSnapshot>
  /** 现在的快照（本地镜像，不走网络）；还没连上＝null */
  snapshot: () => StageSnapshot | null
  /** 订阅快照变化（init、update 都会调）；返回取消订阅 */
  subscribe: (fn: SnapshotListener) => () => void
  /**
   * 发一句话。text 原样发出去（SDK 不往里加任何东西）；想让 AI 知道「此刻状态」就用 withState(话, 状态) 拼好再发。
   * 开始生成了就 resolve（网站已把「在生成」推过来，不等写完）；没发出去（能量不够这类）就 reject。之后的流式、写完、失败都看快照的 live / history / error。
   */
  send: (text: string, opts?: SendOptions) => Promise<void>
  /** 停止生成（已经写出来的字保留） */
  stop: () => Promise<void>
  /** 重新生成最后一条 AI 回复（消耗能量） */
  regenerate: () => Promise<void>
  /** 读更早的历史：读到的随快照的 history 推过来 */
  older: () => Promise<void>
  /**
   * 按分区找回复（0.7.0）：这一局里写了某个分区的 AI 回复，从新到旧一页一页取（每页 messages 正序）。
   * 日记、某个事件这类零零散散夹在几百轮里的分区用它：网站在库里直接查，不用把整局历史 older() 翻到头再自己解析。
   *   zone＝区 id（卡上有的；只能是字母数字下划线横线，写错 → StageError('invalid')，不发请求）
   *   opts.before＝往前翻：只要 id 比它小的（传上一页第一条的 id）；不传＝最新一页，这时带 total
   *   opts.limit＝每页几条（默认 10，最多 50）
   * 删掉 / 回溯 / 重写过的回复网站查不到，自然不在里面。一般不直接调：用 @dianziji/stage/react 的 useZoneHits。
   * 网站还没更新到支持 find：请求被拒（invalid）或超时（network），舞台可以退回 older() 翻历史。
   */
  find: (zone: string, opts?: { before?: number; limit?: number }) => Promise<StageFound>
  /**
   * 存档（整份覆盖，null 清空）。存好了广播 { type: 'save', state, source }。
   * opts.source：谁存的（默认 'app'）。一般交给存档器（createSaver）处理。
   */
  save: (state: StageSave | null, opts?: { source?: SaveSource; persist?: boolean }) => Promise<{ size: number }>
  /**
   * 舞台内购买（0.9.0）：花玩家的能量解锁舞台里的一样东西，网站记一笔和聊天同口径的消费（算在这张卡、这一局上，绑定能量可付）。
   * item＝这样东西的编号（字母数字和 _ . : -，最长 64），同一局同一样只扣一次——再买一次不扣，charged＝false。
   * amount＝要扣的能量。能量不够抛 StageError（code＝insufficient，充值框由网站弹），一分不扣。
   * 买到了记进你自己的存档（网站不替你记买过什么）：`await stage.save({...}, { persist: true })`。
   */
  purchase: (item: string, amount: number, opts?: { title?: string }) => Promise<StagePurchase>
  /**
   * 剧情生图（0.10.0）：请网站按提示词画一张图，和网站聊天页的「剧情生图」是同一个出图入口、同一个价钱，扣玩家的能量。
   * prompt＝提示词；images＝参考图地址（锁人物 / 画风，可不给）；messageId＝画的是哪条 AI 回复（历史里那条消息的 id，必须给）；size＝尺寸（如 '1296x1728'，不给用默认）；model＝用哪一档模型（drawModels() 里的 id，不给用网站默认的）。
   * ★马上返回（status＝queued，cost＝已经扣的能量），图还没好：之后隔几秒调 drawings() 看它画好没有；没画成会自动退能量。
   * 能量不够 / 账号还没开通生图 → StageError('insufficient')（网站自己弹充值）；同一条回复已经有一张在画 → 'busy'。
   * ★别替玩家点：出图要花能量，放一个占位让玩家自己点了再调。
   */
  draw: (o: { prompt: string; messageId: number; images?: string[]; size?: string; model?: string }) => Promise<StageDrawing>
  /** 剧情生图能选哪几档模型、各多少钱（0.10.0）：给玩家挑的时候调一次；draw 不传 model 就用网站默认的那一档 */
  drawModels: () => Promise<StageDrawModel[]>
  /** 这一局画过的图（0.10.0，新的在前，最多 50 张）：进游戏时调一次把画过的图接回来；有图还在画时隔几秒调一次 */
  drawings: () => Promise<StageDrawing[]>
  /** 把画好的一张图存进玩家的素材库（0.10.0）：画好的图是临时地址、会失效，玩家想留下就存——返回的 saved 是永久地址。存过的再存直接返回 */
  keep: (id: number) => Promise<StageDrawing>
  /** 图册（和网站画廊同一套解锁规则；打开图册时再调） */
  gallery: () => Promise<StageGallery>
  /**
   * 角色配音（0.4.0）：请网站用作者给这个角色配的声音念一句，返回音频地址（舞台自己播）。
   * who＝角色名或别名（和角色包对得上就行）；按字数扣玩家能量，同一句同情绪重听不扣（cached）。
   * 角色没配声音 → StageError('no_voice')；能量不够 → 'insufficient'（网站自己会弹充值）。
   * 一般不直接调：用 @dianziji/stage-voice 的 useVoice，它管检查、排队、预取、出错就停。
   */
  speak: (line: { who: string; text: string; emotion?: string }) => Promise<StageSpeech>
  /** 打开网站自己的工具（换模型、挂 MOD、本局、记忆、切到对话、背景音乐播放器、购买语音包、回到卡的主页 launch）。舞台不用自己做这些面板。没连上网站＝false */
  open: (tool: StageTool) => boolean
  /**
   * 背景音乐切歌（0.7.0）：请网站自己的播放器换到卡曲库（snap.bgm）里的某一首，淡出旧曲再换。
   * name＝曲名，或曲名开头（曲库按「家·深夜｜There is Romance」这样起名，传「家·深夜」就行）。
   * 只换「放哪首」，不替玩家开声音：玩家把音乐关了＝记下这首，等他自己打开时放它。
   * 默认单曲循环这首（播放器切到「单曲循环」，直到舞台再切歌或玩家自己换）——场景音乐放完不会跑到别的场景那首；
   * opts.loop＝false：不改玩家的播放顺序。
   * opts.volume＝相对音量 0~1（实际＝玩家在播放器里调的音量 × 它，不改玩家的设置）；不传＝保持上次给的（一开始是 1）。
   * 同一首正在放＝不重播，只调循环 / 音量（可以每次换场景都调；也能拿来做「表演时压低音乐」：再调一次同一首、volume 小一点）。
   * 曲库里没有这首、没连上网站＝false。
   */
  music: (name: string, opts?: { loop?: boolean; volume?: number }) => boolean
  /** 网站上的页面地址（比如 siteUrl('/recharge') 去充值）；连上之前只给路径本身 */
  siteUrl: (path: string) => string
  /** 订阅客户端上的事（存好了 / 失败了），返回取消订阅 */
  on: (fn: (e: StageEvent) => void) => () => void
  /** SDK 之外的代码（会话、组件）也走同一条失败广播（比如游戏规则 onTurn 出错），提示组件就能弹出来 */
  report: (op: StageOp, error: StageError) => void
  /** 不用了：摘掉监听、拒掉还没回的请求 */
  dispose: () => void
}

export type { StageTool } from './protocol'
export { STAGE_TOOLS } from './protocol'

/**
 * 网站老一点（还没发 0.3.3 加的字段）也不让舞台拿到 undefined：缺的补成空的。
 * ★快照字段只加不改：以后再加字段，在这里补一个缺省值。
 */
function withDefaults(s: StageSnapshot): StageSnapshot {
  const c = s.card as Partial<StageSnapshot['card']> & Pick<StageSnapshot['card'], 'id' | 'name'>
  const card = { ...c, avatar: c.avatar ?? '', background: c.background ?? '', menu_background: c.menu_background ?? '' }
  const characters = (s.characters ?? []).map((c) => ({ ...c, voice: c.voice === true }))
  return { ...s, card, shortcuts: s.shortcuts ?? [], bgm: s.bgm ?? [], characters }
}

/**
 * 建桥。一个舞台只建一个（官方例子放在 src/stage.ts）。
 * 参数只给测试用（换掉外层窗口 / 本窗口）；正常不用传。
 */
export function createStage(opts: { parent?: Window; self?: Window } = {}): StageClient {
  const self = opts.self ?? (typeof window !== 'undefined' ? window : undefined)
  const parent = opts.parent ?? (self && self.parent !== self ? self.parent : undefined)

  let snap: StageSnapshot | null = null
  let origin: string | null = null // 第一份 init 从哪来，之后只认它、只往它发
  let seq = 0
  const pending = new Map<string, { ok: (data: unknown) => void; fail: (e: StageError) => void; timer: ReturnType<typeof setTimeout> }>()
  const snapSubs = new Set<SnapshotListener>()
  const listeners = new Set<(e: StageEvent) => void>()
  let readyWait: { ok: (s: StageSnapshot) => void; fail: (e: StageError) => void }[] = []

  const emit = (e: StageEvent) =>
    listeners.forEach((f) => {
      try {
        f(e)
      } catch {
        /* 订阅方自己的错不影响别人 */
      }
    })
  const notify = (changed: readonly (keyof StageSnapshot)[]) =>
    snapSubs.forEach((f) => {
      try {
        f(snap!, changed)
      } catch (e) {
        console.error('[stage] 订阅快照的回调出错：', e)
      }
    })

  const post = (msg: ToSite) => parent?.postMessage(msg, origin ?? '*') // 连上之前只发 ready，里面没有任何数据

  const onMessage = (e: MessageEvent) => {
    if (!parent || e.source !== parent || !isBridgeMessage(e.data)) return
    if (origin && e.origin !== origin) return
    const d = e.data as { v: number; type: string; [k: string]: unknown }
    if (d.v !== PROTOCOL) {
      // 网站和舞台的桥不是同一版：说清楚，别让玩家干等 3 秒再看到「请在网站里打开」
      const err = new StageError('version', d.v > PROTOCOL ? '舞台版本太旧，请作者更新 SDK 后重新上传' : '网站版本太旧，刷新网页再试')
      console.error(`[stage] 网站的桥协议是 v${d.v}，这个舞台是 v${PROTOCOL}`)
      readyWait.forEach((w) => w.fail(err))
      readyWait = []
      return
    }
    if (d.type === 'init') {
      origin = e.origin
      snap = withDefaults(d.snapshot as StageSnapshot)
      readyWait.forEach((w) => w.ok(snap!))
      readyWait = []
      notify(Object.keys(snap) as (keyof StageSnapshot)[])
    } else if (d.type === 'update' && snap) {
      const patch = (d.patch ?? {}) as Partial<StageSnapshot>
      const changed = Object.keys(patch) as (keyof StageSnapshot)[]
      if (!changed.length) return
      snap = { ...snap, ...patch }
      notify(changed)
    } else if (d.type === 'response') {
      const p = pending.get(d.id as string)
      if (!p) return
      pending.delete(d.id as string)
      clearTimeout(p.timer)
      if (d.ok) p.ok(d.data)
      else {
        const err = (d.error ?? {}) as { code?: StageErrorCode; message?: string; retryAfter?: number }
        p.fail(new StageError(err.code ?? 'error', err.message || '出了点问题', err.retryAfter))
      }
    }
  }
  self?.addEventListener('message', onMessage)

  /** 请网站做件事；失败广播一次再抛 */
  function request<T = unknown>(method: StageMethod, args?: unknown): Promise<T> {
    const fail = (error: StageError): never => {
      emit({ type: 'error', op: method, error })
      throw error
    }
    if (!parent || !snap) return Promise.reject(new StageError('unauthorized', '请在电子姬网站里打开这张卡')).catch(fail)
    const id = `r${++seq}`
    return new Promise<T>((ok, no) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        no(new StageError('network', '网站没有回应，稍后再试'))
      }, REQUEST_MS)
      pending.set(id, { ok: ok as (d: unknown) => void, fail: no, timer })
      post({ dzj: 'stage', v: PROTOCOL, type: 'request', id, method, args })
    }).catch(fail)
  }

  return {
    ready() {
      if (snap) return Promise.resolve(snap)
      if (!parent) return Promise.reject(new StageError('unauthorized', '请在电子姬网站里打开这张卡'))
      return new Promise((ok, fail) => {
        readyWait.push({ ok, fail })
        const hello = () => post({ dzj: 'stage', v: PROTOCOL, type: 'ready', sdk: SDK_VERSION })
        hello()
        const every = setInterval(() => (snap ? clearInterval(every) : hello()), HELLO_EVERY_MS)
        setTimeout(() => {
          clearInterval(every)
          if (snap) return
          readyWait = readyWait.filter((w) => w.ok !== ok)
          fail(new StageError('unauthorized', '请在电子姬网站里打开这张卡'))
        }, READY_MS)
      })
    },

    snapshot: () => snap,

    subscribe(fn) {
      snapSubs.add(fn)
      return () => snapSubs.delete(fn)
    },

    send: (text, o) => request('send', o?.zones?.length ? { text, zones: o.zones.map(String) } : { text }),
    stop: () => request('stop'),
    regenerate: () => request('regenerate'),
    older: () => request('older'),

    async find(zone, o) {
      const z = typeof zone === 'string' ? zone.trim() : ''
      if (!FIND_ZONE.test(z)) {
        const e = new StageError('invalid', `分区名不对：${String(zone)}`)
        emit({ type: 'error', op: 'find', error: e })
        throw e
      }
      const before = typeof o?.before === 'number' && o.before > 0 ? Math.floor(o.before) : 0
      const limit = typeof o?.limit === 'number' && Number.isFinite(o.limit) ? Math.min(50, Math.max(1, Math.floor(o.limit))) : 0
      const r = await request<Partial<StageFound> | undefined>('find', { zone: z, ...(before ? { before } : {}), ...(limit ? { limit } : {}) })
      return {
        messages: Array.isArray(r?.messages) ? r.messages : [],
        hasMore: r?.hasMore === true,
        ...(typeof r?.total === 'number' ? { total: r.total } : {}),
      }
    },

    async save(state, o) {
      // persist（0.9.0）：还没发过言也立刻落库（网站现在就建好这一局）。纯游戏舞台从不发言，不加它存档只留在这次打开里
      const r = await request<{ size: number }>('save', o?.persist ? { state, persist: true } : { state })
      emit({ type: 'save', state, source: o?.source ?? 'app' })
      return r
    },

    gallery: () => request<StageGallery>('gallery'),

    purchase: (item, amount, o) => request<StagePurchase>('purchase', { item, amount, ...(o?.title ? { title: o.title } : {}) }),
    speak: (line) => request<StageSpeech>('speak', { who: line.who, text: line.text, emotion: line.emotion ?? '' }),

    draw: (o) => request<StageDrawing>('draw', { prompt: o.prompt, messageId: o.messageId, images: o.images ?? [], ...(o.size ? { size: o.size } : {}), ...(o.model ? { model: o.model } : {}) }),
    drawModels: () => request<StageDrawModel[]>('drawModels'),
    drawings: () => request<StageDrawing[]>('drawings'),
    keep: (id) => request<StageDrawing>('keep', { id }),

    open(tool) {
      if (!parent || !snap || !STAGE_TOOLS.includes(tool)) return false
      request('open', { tool }).catch(() => {})
      return true
    },

    music(name, o) {
      const want = name.trim()
      if (!parent || !snap || !want || !snap.bgm.some((t) => t.name.startsWith(want))) return false
      const v = o?.volume
      request('music', { name: want, loop: o?.loop !== false, ...(typeof v === 'number' && Number.isFinite(v) ? { volume: Math.min(1, Math.max(0, v)) } : {}) }).catch(() => {})
      return true
    },

    siteUrl(path) {
      return `${snap?.site ?? ''}${path.startsWith('/') ? path : `/${path}`}`
    },

    on(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },

    report(op, error) {
      emit({ type: 'error', op, error })
    },

    dispose() {
      self?.removeEventListener('message', onMessage)
      pending.forEach((p) => {
        clearTimeout(p.timer)
        p.fail(new StageError('network', '舞台已关闭'))
      })
      pending.clear()
      snapSubs.clear()
      listeners.clear()
    },
  }
}
