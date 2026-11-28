import { afterEach, describe, expect, it, vi } from 'vitest'
import { createStage, PROTOCOL, StageError, type StageEvent, type StageSnapshot } from '../../src/index'

const SITE = 'https://site.test'

/** 假的外层网站：记下舞台发来的消息；deliver 模拟网站往舞台发消息 */
function fakeSite() {
  const sent: { m: { type: string; id?: string; method?: string; args?: unknown; sdk?: string }; o: string }[] = []
  const parent = { postMessage: (m: never, o: string) => sent.push({ m, o }) } as unknown as Window
  const ls = new Set<(e: unknown) => void>()
  const self = {
    addEventListener: (_t: string, f: (e: unknown) => void) => ls.add(f),
    removeEventListener: (_t: string, f: (e: unknown) => void) => ls.delete(f),
  } as unknown as Window
  const deliver = (data: unknown, o: { origin?: string; source?: unknown } = {}) =>
    ls.forEach((f) => f({ data, origin: o.origin ?? SITE, source: o.source === undefined ? parent : o.source }))
  const requests = () => sent.filter((x) => x.m.type === 'request').map((x) => x.m)
  return {
    sent,
    parent,
    self,
    deliver,
    init: (snap: StageSnapshot) => deliver({ dzj: 'stage', v: PROTOCOL, type: 'init', snapshot: snap }),
    update: (patch: Partial<StageSnapshot>) => deliver({ dzj: 'stage', v: PROTOCOL, type: 'update', patch }),
    requests,
    lastRequest: () => requests().at(-1)!,
    reply: (id: string, data?: unknown) => deliver({ dzj: 'stage', v: PROTOCOL, type: 'response', id, ok: true, data }),
    refuse: (id: string, code: string, message: string) => deliver({ dzj: 'stage', v: PROTOCOL, type: 'response', id, ok: false, error: { code, message } }),
  }
}

export const snapOf = (p: Partial<StageSnapshot> = {}): StageSnapshot => ({
  card: { id: 'c1', name: '卡', avatar: '', background: '', menu_background: '' },
  site: SITE,
  user: null,
  asset_base: 'https://img.test',
  slots: [],
  state_schema: null,
  image_pack: null,
  setup: { text: '', fields: [] },
  shortcuts: [],
  bgm: [],
  characters: [],
  history: [{ id: 1, role: 'assistant', kind: 'opening', content: '开场' }],
  has_more: false,
  save: null,
  live: null,
  error: null,
  meta: { model: 'm', channel: 'c', dev: false },
  safe_area: { top: 0, right: 0, bottom: 0, left: 0 },
  ...p,
})

async function connected(p: Partial<StageSnapshot> = {}) {
  const site = fakeSite()
  const stage = createStage({ parent: site.parent, self: site.self })
  const ready = stage.ready()
  site.init(snapOf(p))
  await ready
  return { site, stage }
}

afterEach(() => vi.useRealTimers())

describe('握手', () => {
  it('ready：先发 ready（目标 *，只带 SDK 版本），收到 init 就拿到快照；之后只往那个网站发', async () => {
    const site = fakeSite()
    const stage = createStage({ parent: site.parent, self: site.self })
    expect(stage.snapshot()).toBeNull()
    const p = stage.ready()
    expect(site.sent[0]).toMatchObject({ m: { type: 'ready', dzj: 'stage', v: PROTOCOL }, o: '*' })
    site.init(snapOf())
    expect((await p).card.id).toBe('c1')
    expect(stage.snapshot()?.card.id).toBe('c1')
    void stage.send('你好').catch(() => {})
    expect(site.sent.at(-1)).toMatchObject({ m: { type: 'request', method: 'send' }, o: SITE })
  })

  it('网站老一点、没发 0.3.3 加的字段：补成空的，舞台拿不到 undefined', async () => {
    const site = fakeSite()
    const stage = createStage({ parent: site.parent, self: site.self })
    const p = stage.ready()
    const old = snapOf() as Record<string, unknown>
    delete old.shortcuts
    delete old.bgm
    delete old.characters
    old.card = { id: 'c1', name: '卡' }
    site.init(old as never)
    const s = await p
    expect(s.shortcuts).toEqual([])
    expect(s.bgm).toEqual([])
    expect(s.characters).toEqual([])
    expect(s.card).toEqual({ id: 'c1', name: '卡', avatar: '', background: '', menu_background: '' })
  })

  it('网站没发 0.4.0 的 characters[].voice：补成 false', async () => {
    const site = fakeSite()
    const stage = createStage({ parent: site.parent, self: site.self })
    const p = stage.ready()
    site.init({ ...snapOf(), characters: [{ names: ['妈妈'], image: '', desc: '' }] } as never)
    expect((await p).characters).toEqual([{ names: ['妈妈'], image: '', desc: '', voice: false }])
  })

  it('不在网站里（没有外层窗口）：ready 直接失败，说请在网站里打开', async () => {
    const site = fakeSite()
    const stage = createStage({ self: site.self })
    await expect(stage.ready()).rejects.toMatchObject({ code: 'unauthorized', message: '请在电子姬网站里打开这张卡' })
  })

  it('外层网站一直不给快照：3 秒后失败；期间隔一会儿重发 ready', async () => {
    vi.useFakeTimers()
    const site = fakeSite()
    const stage = createStage({ parent: site.parent, self: site.self })
    const p = stage.ready()
    const fail = expect(p).rejects.toMatchObject({ code: 'unauthorized' })
    await vi.advanceTimersByTimeAsync(3100)
    await fail
    expect(site.sent.filter((x) => x.m.type === 'ready').length).toBeGreaterThan(3)
  })

  it('只认外层网站、只认桥上的消息、只认第一次 init 的来源、只认同一版协议', async () => {
    const { site, stage } = await connected()
    const seen: string[] = []
    stage.subscribe((_s, changed) => seen.push(changed.join(',')))
    site.deliver({ dzj: 'stage', v: PROTOCOL, type: 'update', patch: { has_more: true } }, { source: {} })
    site.deliver({ dzj: 'stage', v: PROTOCOL, type: 'update', patch: { has_more: true } }, { origin: 'https://evil.test' })
    site.deliver({ type: 'update', patch: { has_more: true } })
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    site.deliver({ dzj: 'stage', v: PROTOCOL + 1, type: 'update', patch: { has_more: true } })
    expect(err).toHaveBeenCalled()
    expect(seen).toEqual([])
    expect(stage.snapshot()?.has_more).toBe(false)
  })
})

describe('快照', () => {
  it('update 只给变了的几项：合进镜像，告诉订阅方变了哪些；空的不通知', async () => {
    const { site, stage } = await connected()
    const fn = vi.fn()
    const off = stage.subscribe(fn)
    site.update({ live: { said: '你好', text: '<正文>她', reasoning: '' } })
    expect(fn).toHaveBeenLastCalledWith(expect.objectContaining({ live: { said: '你好', text: '<正文>她', reasoning: '' }, card: expect.objectContaining({ id: 'c1', name: '卡' }) }), ['live'])
    site.update({})
    expect(fn).toHaveBeenCalledTimes(1)
    off()
    site.update({ has_more: true })
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('换局 / 读档：网站再发一次 init，整份换掉', async () => {
    const { site, stage } = await connected()
    const fn = vi.fn()
    stage.subscribe(fn)
    site.init(snapOf({ card: { id: 'c2', name: '别的局', avatar: '', background: '', menu_background: '' } }))
    expect(stage.snapshot()?.card.id).toBe('c2')
    expect(fn.mock.calls[0][1]).toContain('history')
  })

  it('订阅方自己抛错：只打日志，不影响别的订阅方', async () => {
    const { site, stage } = await connected()
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const ok = vi.fn()
    stage.subscribe(() => {
      throw new Error('坏')
    })
    stage.subscribe(ok)
    site.update({ has_more: true })
    expect(ok).toHaveBeenCalled()
    expect(err).toHaveBeenCalled()
  })
})

describe('请求', () => {
  it('send / stop / regenerate / older / gallery：发 request，网站回 ok 就 resolve', async () => {
    const { site, stage } = await connected()
    const cases: [() => Promise<unknown>, string, unknown][] = [
      [() => stage.send('你好'), 'send', { text: '你好' }],
      [() => stage.send('你好', { zones: ['scene', 'narrative'] }), 'send', { text: '你好', zones: ['scene', 'narrative'] }],
      [() => stage.send('你好', { zones: [] }), 'send', { text: '你好' }],
      [() => stage.stop(), 'stop', undefined],
      [() => stage.regenerate(), 'regenerate', undefined],
      [() => stage.older(), 'older', undefined],
    ]
    for (const [call, method, args] of cases) {
      const p = call()
      const r = site.lastRequest()
      expect(r).toMatchObject({ method, args })
      site.reply(r.id!)
      await expect(p).resolves.toBeUndefined()
    }
    const g = stage.gallery()
    site.reply(site.lastRequest().id!, { turns: 3, previews: [], packs: [] })
    await expect(g).resolves.toEqual({ turns: 3, previews: [], packs: [] })
  })

  it('speak（0.4.0）：带 who / text / emotion，回音频地址；没配声音＝no_voice、不可重试', async () => {
    const { site, stage } = await connected()
    const p = stage.speak({ who: '妈妈', text: '跟你说了多少遍' })
    const r = site.lastRequest()
    expect(r).toMatchObject({ method: 'speak', args: { who: '妈妈', text: '跟你说了多少遍', emotion: '' } })
    site.reply(r.id!, { url: 'https://r2.test/a.mp3', cost: 20, cached: false })
    await expect(p).resolves.toEqual({ url: 'https://r2.test/a.mp3', cost: 20, cached: false })

    const q = stage.speak({ who: '路人', text: '嗯', emotion: '冷淡' })
    site.refuse(site.lastRequest().id!, 'no_voice', '这个角色没配声音')
    const e = await q.catch((x: StageError) => x)
    expect(e).toMatchObject({ code: 'no_voice' })
    expect((e as StageError).retryable).toBe(false)
  })

  it('剧情生图（0.10.0）：draw 带提示词 / 回复编号 / 参考图（可选尺寸、模型）；drawings / keep / drawModels 原样转给网站', async () => {
    const { site, stage } = await connected()
    const job = { id: 7, status: 'queued', url: '', saved: '', error: '' }
    const p = stage.draw({ prompt: '她在天台', messageId: 12, images: ['https://r2.test/ref.webp'], size: '1296x1728', model: 'flash' })
    const r = site.lastRequest()
    expect(r).toMatchObject({ method: 'draw', args: { prompt: '她在天台', messageId: 12, images: ['https://r2.test/ref.webp'], size: '1296x1728', model: 'flash' } })
    site.reply(r.id!, job)
    await expect(p).resolves.toEqual(job)
    // 不给参考图 / 尺寸 / 模型：images 给空数组，另外两样不带
    const q = stage.draw({ prompt: '只有文字', messageId: 13 })
    expect(site.lastRequest().args).toEqual({ prompt: '只有文字', messageId: 13, images: [] })
    site.reply(site.lastRequest().id!, job)
    await q

    const d = stage.drawings()
    expect(site.lastRequest()).toMatchObject({ method: 'drawings' })
    site.reply(site.lastRequest().id!, [job])
    await expect(d).resolves.toEqual([job])

    const k = stage.keep(7)
    expect(site.lastRequest()).toMatchObject({ method: 'keep', args: { id: 7 } })
    site.reply(site.lastRequest().id!, { ...job, status: 'succeeded', saved: 'https://r2.test/s.webp' })
    await expect(k).resolves.toMatchObject({ saved: 'https://r2.test/s.webp' })

    const m = stage.drawModels()
    expect(site.lastRequest()).toMatchObject({ method: 'drawModels' })
    site.reply(site.lastRequest().id!, [{ id: 'flash', name: 'Flash', price: 100, isDefault: true }])
    await expect(m).resolves.toHaveLength(1)
  })

  it('网站拒了：抛 StageError（code / 中文原因），同时广播一次 error', async () => {
    const { site, stage } = await connected()
    const events: StageEvent[] = []
    stage.on((e) => events.push(e))
    const p = stage.send('你好')
    site.refuse(site.lastRequest().id!, 'insufficient', '能量不够')
    await expect(p).rejects.toMatchObject({ code: 'insufficient', message: '能量不够' })
    expect(events[0]).toMatchObject({ type: 'error', op: 'send', error: { code: 'insufficient' } })
    expect((events[0] as { error: StageError }).error.retryable).toBe(false)
  })

  it('网站 15 秒没回：network（能再试）', async () => {
    vi.useFakeTimers()
    const { stage } = await connected()
    const p = stage.stop()
    const fail = expect(p).rejects.toMatchObject({ code: 'network' })
    await vi.advanceTimersByTimeAsync(15_100)
    await fail
  })

  it('还没连上就请求：unauthorized，不发消息', async () => {
    const site = fakeSite()
    const stage = createStage({ parent: site.parent, self: site.self })
    stage.on(() => {})
    await expect(stage.send('你好')).rejects.toMatchObject({ code: 'unauthorized' })
    expect(site.requests()).toEqual([])
  })

  it('存档：存好了广播 save（带上是谁存的）', async () => {
    const { site, stage } = await connected()
    const events: StageEvent[] = []
    stage.on((e) => events.push(e))
    const p = stage.save({ hp: 3 }, { source: 'panel' })
    expect(site.lastRequest()).toMatchObject({ method: 'save', args: { state: { hp: 3 } } })
    site.reply(site.lastRequest().id!, { size: 8 })
    await expect(p).resolves.toEqual({ size: 8 })
    expect(events).toEqual([{ type: 'save', state: { hp: 3 }, source: 'panel' }])
  })

  it('dispose：还没回的请求失败，之后的消息不再理', async () => {
    const { site, stage } = await connected()
    const p = stage.stop()
    stage.dispose()
    await expect(p).rejects.toMatchObject({ code: 'network' })
    const fn = vi.fn()
    stage.subscribe(fn)
    site.update({ has_more: true })
    expect(fn).not.toHaveBeenCalled()
  })
})

describe('背景音乐切歌 music（0.7.0）', () => {
  const bgm = [
    { name: '家·白天｜Clear Air', url: 'https://x/a.mp3' },
    { name: '家·深夜｜There is Romance', url: 'https://x/b.mp3' },
  ]
  it('曲名开头对得上：发 music 请求（名字去掉首尾空格），返回 true', async () => {
    const { site, stage } = await connected({ bgm })
    expect(stage.music(' 家·深夜 ')).toBe(true)
    expect(site.lastRequest()).toMatchObject({ method: 'music', args: { name: '家·深夜', loop: true } })
    expect(stage.music('家·白天｜Clear Air', { loop: false })).toBe(true)
    expect(site.lastRequest()).toMatchObject({ method: 'music', args: { name: '家·白天｜Clear Air', loop: false } })
  })

  it('volume：夹在 0~1 之间带上；不传就不带（网站保持上次的）', async () => {
    const { site, stage } = await connected({ bgm })
    stage.music('家·深夜', { volume: 0.3 })
    expect(site.lastRequest()).toMatchObject({ method: 'music', args: { name: '家·深夜', loop: true, volume: 0.3 } })
    stage.music('家·深夜', { volume: 7 })
    expect(site.lastRequest()).toMatchObject({ args: { volume: 1 } })
    stage.music('家·深夜')
    expect(site.lastRequest()?.args).not.toHaveProperty('volume')
  })

  it('曲库里没有、空名字：false，不发请求', async () => {
    const { site, stage } = await connected({ bgm })
    const n = site.requests().length
    expect(stage.music('医院')).toBe(false)
    expect(stage.music('  ')).toBe(false)
    expect(site.requests().length).toBe(n)
  })

  it('还没连上：false', () => {
    const site = fakeSite()
    expect(createStage({ parent: site.parent, self: site.self }).music('家·深夜')).toBe(false)
  })
})

describe('打开网站工具 open / 网站地址 siteUrl', () => {
  it('连上之后：发 open 请求，返回 true；不认识的工具名不发', async () => {
    const { site, stage } = await connected()
    expect(stage.open('model')).toBe(true)
    expect(site.lastRequest()).toMatchObject({ method: 'open', args: { tool: 'model' } })
    const n = site.requests().length
    expect(stage.open('wallet' as never)).toBe(false)
    expect(site.requests().length).toBe(n)
  })

  it('还没连上：false', () => {
    const site = fakeSite()
    expect(createStage({ parent: site.parent, self: site.self }).open('mod')).toBe(false)
  })

  it('open(\'bgm\')（0.7.0）：打开网站的背景音乐播放器', async () => {
    const { site, stage } = await connected()
    expect(stage.open('bgm')).toBe(true)
    expect(site.lastRequest()).toMatchObject({ method: 'open', args: { tool: 'bgm' } })
  })

  it('siteUrl：连上前只给路径，连上后拼网站地址', async () => {
    const site = fakeSite()
    const stage = createStage({ parent: site.parent, self: site.self })
    expect(stage.siteUrl('recharge')).toBe('/recharge')
    const p = stage.ready()
    site.init(snapOf())
    await p
    expect(stage.siteUrl('/recharge')).toBe(`${SITE}/recharge`)
  })
})

describe('report', () => {
  it('SDK 之外的失败也走同一条广播', async () => {
    const { stage } = await connected()
    const fn = vi.fn()
    stage.on(fn)
    stage.report('turn', new StageError('error', '规则出错'))
    expect(fn).toHaveBeenCalledWith({ type: 'error', op: 'turn', error: expect.any(StageError) })
  })
})

describe('按分区找回复 find（0.7.0）', () => {
  it('发 find 请求（分区名去空格、before / limit 规整），回来的结果原样给', async () => {
    const { site, stage } = await connected()
    const p = stage.find(' diary ', { before: 120.7, limit: 999 })
    expect(site.lastRequest()).toMatchObject({ method: 'find', args: { zone: 'diary', before: 120, limit: 50 } })
    const msgs = [{ id: 3, role: 'assistant', kind: null, content: '<diary>早</diary>' }]
    site.reply(site.lastRequest().id!, { messages: msgs, hasMore: true })
    await expect(p).resolves.toEqual({ messages: msgs, hasMore: true })
  })

  it('不传 before / limit：只带分区名；第一页带 total', async () => {
    const { site, stage } = await connected()
    const p = stage.find('diary')
    expect(site.lastRequest().args).toEqual({ zone: 'diary' })
    site.reply(site.lastRequest().id!, { messages: [], hasMore: false, total: 0 })
    await expect(p).resolves.toEqual({ messages: [], hasMore: false, total: 0 })
  })

  it('乱的 before / limit 不带：负数、0、NaN', async () => {
    const { site, stage } = await connected()
    void stage.find('diary', { before: -3, limit: Number.NaN })
    expect(site.lastRequest().args).toEqual({ zone: 'diary' })
    void stage.find('diary', { limit: 0 })
    expect(site.lastRequest().args).toEqual({ zone: 'diary', limit: 1 })
  })

  it('网站回的缺字段：补成空的（老网站 / 出错不会拿到 undefined）', async () => {
    const { site, stage } = await connected()
    const p = stage.find('diary')
    site.reply(site.lastRequest().id!)
    await expect(p).resolves.toEqual({ messages: [], hasMore: false })
  })

  it('分区名不对：invalid，不发请求，广播 error', async () => {
    const { site, stage } = await connected()
    const events: StageEvent[] = []
    stage.on((e) => events.push(e))
    for (const z of ['', '  ', 'di%ary', '<diary>', 'a'.repeat(65)]) await expect(stage.find(z)).rejects.toMatchObject({ code: 'invalid' })
    expect(site.requests().filter((r) => r.method === 'find')).toEqual([])
    expect(events.every((e) => e.type === 'error' && e.op === 'find')).toBe(true)
  })

  it('网站拒了（老网站不认识 find）：照原样失败', async () => {
    const { site, stage } = await connected()
    const p = stage.find('diary')
    site.refuse(site.lastRequest().id!, 'invalid', '不认识的请求：find')
    await expect(p).rejects.toMatchObject({ code: 'invalid' })
  })

  it('网站没回（更老的网站直接不理）：超时 network', async () => {
    vi.useFakeTimers()
    const { stage } = await connected()
    const p = stage.find('diary')
    const fail = expect(p).rejects.toMatchObject({ code: 'network' })
    await vi.advanceTimersByTimeAsync(15_100)
    await fail
  })
})
