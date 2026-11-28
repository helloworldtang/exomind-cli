# exomind-cli

npm 包 `exomind`(TypeScript + commander + tsup),用户态 CLI,通过 REST 调 myExoMindManager(exomind-api.ai-as.cn)。独立仓库(remote: helloworldtang/exomind-cli)。

## 发版铁则:改了代码必须 bump 版本 + push tag(否则 npm 不更新)

npm 发布由 **GitHub Action 在收到 tag 时触发** `npm publish`。**只 push commit、不 push tag,不会发 npm;tag 是触发器。**

- **任何代码改动都要 bump 版本**:`npm version patch`(纯文案/小修)/ `minor`(新命令/新选项/行为变更)/ `major`(破坏性)。
- `npm version` 要求**工作树干净**,顺序:
  1. 改 src/
  2. `npm run build`(tsup → dist/cli.js,**dist/ gitignored,不用提交**)
  3. `npm test`(`node --test --import tsx test/*.test.ts`,无网络/服务器依赖)
  4. **先 commit 代码改动**(工作树必须干净,npm version 才肯跑)
  5. `npm version patch`(自动 commit package.json 版本号 + 打 tag `vX.Y.Z`)
  6. `git push origin main --tags` → GA 自动 `npm publish`(`prepublishOnly: npm run build` 会重建 dist/)
- tag 首次 push 偶发 GitHub 443 超时,重试 `git push origin vX.Y.Z` 即过。
- **改了发布工作流或 `scripts/preflight.mjs` 后,用 Actions 页面 dispatch「Release」+ `dry_run=true` 试跑**(只构建 + 自检,不发布)。同版本重发必然 403,拿真版本试等于「改坏了也测不出来」;试跑后确认「发布到 npm / 确认版本已在 registry 可见 / 建 GitHub Release」三步为 skipped。
- 本机可先跑自检:`npm run build && node scripts/preflight.mjs --skip-registry`(补 `--allow-published` 时,已发布版本只提示不报错)。
- **加/改命令或选项后,发版前到 manager 仓跑镜像护栏**(2026-10-14 教训入册):`cd ../myExoMindManager && .venv/bin/python -m pytest tests/test_client_contract.py tests/test_public_pages_consistency.py -q`。两份镜像清单(端点/子命令/选项)只在服务端仓,CLI 单仓测试全绿不代表契约同步——v0.27.0/v0.28.0 连续两次被咬。
- **commit message 不加 Co-Authored-By**(全局规则)。

## 构建 / 测试 / 本地试用

- 构建:`npm run build`(tsup → dist/cli.js)。
- 类型检查:`npx tsc --noEmit`(tsup **不做**类型检查,tsc 零错误是质量门,CI 同样跑)。
- 测试:`npm test`(无网络/服务器依赖,全量见运行输出)。
- 本地试用:`npm run build && node dist/cli.js <cmd>`,或 `npm link` 后直接 `exomind <cmd>`。

## 结构

- `src/cli.ts`:commander 命令注册(各命令 + 选项)。
- `src/commands/*.ts`:各命令实现(draft / ingest / ...)。
- `src/api.ts`:REST 客户端(ApiClient.post/get)+ opTimeout(各操作超时)。
- 命令 → ApiClient → myExoMindManager REST API。
