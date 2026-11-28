---
'@dianziji/stage': minor
---

剧情生图 `stage.draw({ prompt, messageId, images })`：请网站按提示词画一张图，和聊天页的「剧情生图」同一个入口、同一个价钱，扣玩家能量；马上返回、图还在画，用 `stage.drawings()` 看这一局画过的图和进度。画好的图是临时地址，玩家想留下用 `stage.keep(id)` 存进素材库拿永久地址。 `stage.drawModels()` 列出能选的出图模型和价钱，`draw` 可以带 `model` 指定用哪一档。 桥协议只加不改：新请求 `draw` / `drawings` / `keep` / `drawModels`。**需要网站 2026-11-24 之后的部署**（老网站回「不认识的请求」）。
