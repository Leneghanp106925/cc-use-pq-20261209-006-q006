# 童装检验与放行台

本地模拟的成衣质量和仓储记录。所有物料、批号、检验项目、实验室、测量和阈值均为合成示例，不能用作实际国标合规判断。本工具不连接实验室或真实仓库。

- Node.js 22.23.4，锁定 Rollup 3.29.5、Playwright Core 1.56.0。
- `npm start`：在 http://127.0.0.1:4173 打开批次总览。可用 `?mode=full` 打开等价整包入口。
- `npm test`：运行质量、仓储、恢复及 HTTP 业务测试。
- `npm run build`：生成两个构建、分包清单和各资源大小。
- `npm run acceptance`：启动真实 Chromium，以冷缓存、400 像素和约 640 Kib/s 模拟下行比较两条完整业务链。浏览器路径默认 /ms-playwright/chromium-1194/chrome-linux/chrome，可通过 CHROMIUM_EXECUTABLE 指定预装程序。

档案默认存入 `var/desk.json`；可用 TEXTILE_FILE 指定独立文件。一个本地服务进程负责一份档案。默认模拟角色魏工（检验）、邱工（化学质量）、罗工（结构质量）、韩工（处置）、林工（仓储）仅供本地演示。

## 办理

登记成衣批时必须提供款式所需的全部部件及物料批号。物料报告可同时用于引用该物料的不同成衣批。一个样品、一个检验项目可以有多版报告，最新版本参与当前判断；迟来的旧版归档。同版的不同内容拒收。每项报告须使用模拟目录规定的单位与方法。

应检项目按岗位划分为两段：化学质量岗负责物料的重金属与增塑剂，结构质量岗负责成衣的附件拉力、洗后尺寸和洗后外观。两岗位各自核对本岗材料并在当前报告上签认，签认冻结本岗所用报告版本。已签认的岗位若其范围内没有报告变动，无需重复办理；若本岗范围内出现新版报告或结果变化，该岗签认转为待重新核验，只由该岗重新签认。主管只能在两岗位当前实际覆盖完整时办结放行。

全部应检项目通过、且两岗位均已在当前报告上签认后可签发放行单；主管也可明确暂扣。凭证冻结当时所用证据和各岗位当时签认版本并可按原版本下载、查看。新报告可能使现有放行需要复核；此时仍能查看旧凭证，库存不得再出库。当前确认必须基于操作者看到的报告集合、岗位签认和处置版次。历史凭证在报告更新后仍按原版本查证，旧签认的签认材料不随更正重写。

每次出库有全局不重复的交接单、交接方、数量、当时所依据的处置单及两岗位签认版本；只能从实际剩余数量和当前放行余额中办理，且有岗位签认失效时不得出库。出库过程中若某岗位已因新版报告重新签认，新的交接单会列明其失效后重签的岗位与项目，旧的交接单保留当时依据。物料追查同时展示使用批次、当前库存、已经发生的流向以及各岗位签认历史和失效项目。重复办理使用相同的操作者、请求号和业务输入取得原回执。已签凭证及出库记录不随更正重写。

## 公开 HTTP

- GET /api/catalog、/api/dashboard：模拟目录及总览（含各岗位签认状态）。
- POST /api/batches：actor、request、id、style、manufactured、quantity 和 parts（role、lot、supplier）。
- GET /api/batches/G-101：检验矩阵、两岗位签认、处置历史和库存。
- POST /api/reports：actor、request、target（material 或 garment）、lot、code、method、unit、value、revision、document、laboratory、tested、note。
- GET /api/reports?target=material&lot=CT-21&code=metals：报告历史。
- POST /api/batches/G-101/signoff/chemical、/signoff/structural：actor（qiu 或 luo）、request、expectedVersion、fingerprint、note。已有效签认不得在相同报告上重复办理。
- POST /api/batches/G-101/decision：actor、request、expectedVersion、fingerprint、outcome（released 或 held）、note。
- GET /api/batches/G-101/certificate?version=1；加 download=1 可下载原凭证。/compare?before=1&after=2 比较新旧（含各岗位签认版次）。
- GET /api/batches/G-101/stock；POST /api/batches/G-101/ship 提交 actor、request、reference、destination、quantity、expectedRemaining、decision、fingerprint。
- GET /api/trace/CT-21；/api/trace/CT-21/export 下载同一追查范围。

数量均为件，日期使用 YYYY-MM-DD。错误回复提供 code、message 和可选 detail。岗位签认错误分别为 evidence-changed（报告已变）、signoff-changed（签认已新版）、same-signoff（相同报告重复签认）、station-scope（本岗尚有不合格或缺失）；放行缺少覆盖为 coverage，过期岗位签认出库为 approval-expired。
