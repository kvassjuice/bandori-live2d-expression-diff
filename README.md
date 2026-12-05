# BanG Dream! Live2D 差分助手

为 [live2d.haneoka.org](https://live2d.haneoka.org/) 增加动作 × 表情批量匹配与导出能力的用户脚本。

当前版本：**3.0.0**

## 安装

- Greasy Fork：https://greasyfork.org/zh-CN/scripts/609232
- OpenUserJS：https://openuserjs.org/scripts/kvassjuice/BanG_Dream!_Live2D_%E5%B7%AE%E5%88%86%E5%8A%A9%E6%89%8B%EF%BC%9A%E5%8A%A8%E4%BD%9C%C3%97%E8%A1%A8%E6%83%85%E6%89%B9%E9%87%8F%E5%8C%B9%E9%85%8D
- 直接安装：[bandori-live2d-expression-diff.user.js](./bandori-live2d-expression-diff.user.js)

需要浏览器已安装 Tampermonkey / Violentmonkey 等用户脚本管理器。

## 功能

- **智能匹配并生成**：按动作语义（名称 / 日文罗马音 / 表情参数）匹配最合适的表情，同姿势不同角度保持一致，表情少时自动放宽复用
- **按范围下载**：当前动作 × 当前表情、当前动作 × 全部表情、全部动作 × 当前表情、全部 × 全部
- **缩略图网格预览**：浅色卡片 + 文件名标签，点击在画布预览，悬停下载单帧
- **选择角色 / 服装批量下载**：按 `角色/服装` 两级目录打包，支持 GBP 与 Our Notes
- **暂停 / 继续**：暂停后保留进度与已生成数据，从断点恢复
- **终止**：立即停止并把已截取的图片自动打包导出
- **自定义尺寸**：250×250 默认，另有 200/300/400 预设，支持 X/Y 偏移与缩放
- **逐帧构图归一化**：按头部宽度统一缩放，保证整批人物大小一致
- **后台持续生成**：切换到其他标签页仍按真实时间推进
- 支持自动构图（半身）、高质量缩放、ZIP 打包、快速生成（等待时间 0.001–10 秒，默认 0.1 秒）

## 更新

本仓库是唯一代码源。Greasy Fork 与 OpenUserJS 均已绑定本仓库自动同步，推送后自动更新。

本地发布：

```powershell
./publish.ps1 -Bump patch -Message "fix: ..."
```

## 许可

MIT
