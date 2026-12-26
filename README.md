# BanG Dream! Live2D 差分助手

[live2d.haneoka.org](https://live2d.haneoka.org/) 的用户脚本：批量生成 Live2D 动作 × 表情差分，自动截图、打包 ZIP。

当前版本：**3.31.0**

分发主页：**https://kvassjuice.github.io/bandori-live2d-expression-diff/**

## 功能

- 智能匹配动作与表情，批量截图导出
- 实时高清预览 + 超采样截图
- 范围快捷按钮（当前×当前 / 当前×全部 / 全部×当前 / 全部×全部），支持数字键 `1`–`4` 快速切换
- 快速生成模式：冻结帧免空等、适配与超采样跨帧复用，大批量出图更快
- 支持打包 ZIP、默认表情、自动构图、失败自动重试与断点暂停
- **可拖拽动作控制条**：自由拖到画布旁，选择动作后播放、暂停/继续模型动作，并可一键按当前构图截取模型当前帧下载 PNG

## 安装

1. 安装 Tampermonkey / Violentmonkey
2. 打开[分发主页](https://kvassjuice.github.io/bandori-live2d-expression-diff/)一键安装，或使用：
   [Greasy Fork](https://greasyfork.org/zh-CN/scripts/609232) · [OpenUserJS](https://openuserjs.org/scripts/kvassjuice/BanG_Dream!_Live2D_%E5%B7%AE%E5%88%86%E5%8A%A9%E6%89%8B%EF%BC%9A%E5%8A%A8%E4%BD%9C%C3%97%E8%A1%A8%E6%83%85%E6%89%B9%E9%87%8F%E5%8C%B9%E9%85%8D) · [直接安装](./bandori-live2d-expression-diff.user.js)
3. 打开站点[live2d.haneoka.org](https://live2d.haneoka.org/) ，右下角出现面板

## 更新日志

### 3.31.0

- 新增可拖拽的动作控制条（位置持久化）：可选动作播放、暂停/继续模型动画，暂停后可直接截取当前帧并下载 PNG（沿用当前尺寸、自动构图与镜像设置）
- 合并 3.30.14 对 GBP 胸像比例的微调

### 3.30.13

- GBP 胸像不再收敛到固定 30%~31%，改为按当前模型实测的胸下缘截取；Our Notes 口径不变

### 3.30.12

- 批量截图提速：冻结帧等待 120ms → 24ms，去掉每帧重复整帧重绘，构图适配同动作内复用缓存，快速批量跨帧保留超采样分辨率
- 新增分发主页（GitHub Pages）

### 3.30.11

- 范围选择改为 2×2 常驻快捷按钮，单击即选，支持数字键 `1`–`4`
- 按钮实时显示各范围数量，兼容旧偏好与隐藏下拉状态

## 说明

非官方粉丝工具，素材权利归各自权利人，请勿商用。MIT 许可。
