# PinCut · 点哪抠哪（纯浏览器免费无水印 AI 抠图）

基于 **Vite + React + Tailwind CSS + Transformers.js (`Xenova/slimsam-77-uniform`)** 构建的 100% 纯前端交互式抠图网页工具。

## 核心特点
- **指哪抠哪**：左键点「保留」（如手里的果子），右键点「排除」（如手），毫秒级实时更新选区。
- **0 服务器成本**：AI 模型缓存在用户本地浏览器，通过 WebGPU / WASM 调用用户本地算力，图片不上传云端。
- **边缘与贴纸美化**：支持边缘柔和羽化、免费贴纸描边（自定义粗细与颜色）、自动裁剪透明留白。
- **纯净无水印导出**：原图分辨率导出 PNG（透明底）/ JPG（自定义底色），支持一键复制 PNG 到剪贴板和 `Ctrl+V` 粘贴入图。
- **中英双语 + 模型源切换**：右上角自带 `中/EN` 切换及 `国内镜像 (hf-mirror)` / `Hugging Face 官方` 切换。

## 本地运行
确保电脑已安装 Node.js (v18+)：

```bash
npm install
npm run dev
```

打开终端显示的 `http://localhost:5173` 即可测试。

## 免费上线到 Cloudflare Pages（0 元运维）
1. 将本项目推送到你的 GitHub 仓库。
2. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/) -> **Workers & Pages** -> **Create** -> **Pages** -> **Connect to Git**。
3. 构建设置：
   - **Build command**: `npm run build`
   - **Build output directory**: `dist`
4. 点击部署，几分钟内即可获得免费的 HTTPS 网址；也可以在 **Custom domains** 中绑定你之前买过的域名。

## （可选）替换为自己的 Cloudflare R2 模型托管
如果你希望国内外用户都拥有极致稳定的模型加载速度：
1. 从 `Xenova/slimsam-77-uniform` 下载模型文件上传到免费的 Cloudflare R2 存储桶并开启公开访问域名（如 `https://models.yourdomain.com/`）。
2. 将 `src/App.jsx` 和 `src/workers/samWorker.js` 中的默认 `remoteHost` 改为你的 R2 域名即可。
