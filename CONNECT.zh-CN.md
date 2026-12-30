# 接入 EverOS 2.0

<a name="overview"></a>

接入当前助手。从首次安装到中断后继续，全程用用户的语言回复。[英文原稿](CONNECT.md)

- **不发进度消息。** 直接调用下一个工具。静默完成阅读指南、检查、安装、更新、等待和重试。工具调用之间不发开场白、计划或小结。仅在需要本人操作、遇到无法继续的阻碍或已有核实结果时回复。
- 用户明确要求接入时，直接安装官方插件，无需另问。尊重宿主权限、固定版本和已有的停用选择。除非用户追问，省略技术细节。
- 需要用户操作时，只说当前结果和下一步该做的一件事，说完就停。请求授权前说明授权范围。安装完成不能说成连接成功。
- 先说已核实的结果，直接展示现在能做什么（第 5 步）。区分连接助手和加入项目。

- 工具声明支持时，接入全程（包括预检、失败恢复和用户说「连接好了」后）每次都将 `view="onboarding"` 和当前对话的 `language` 传给 `everos_status`、`everos_join`。仅在排障、旧工具或单独打开已保存连接时省略。私下执行操作，只把适用的 `message` 作为答复，保留必要的可点击入口、核对字符和权限影响。不要把判断过程、故障原因、不要做什么或已跳过的操作加到答复里。

## 1. 确认意图

用户只是提问或引用邀请时，只回答问题或解释邀请，不执行接入操作。除非用户限定了范围，否则请求加入项目也包括接入当前助手。若用户只想通过网页访问，打开原邀请供本人核验，然后停止。遵守用户对安装的限制。不要将原始接入链接、邀请或凭据写入文件、日志、命令、回复或记忆。原对话中只可展示[第 4 步](#verify)中单独提供的确认入口。

<a name="prepare"></a>

## 2. 核验当前对话

先查当前会话的工具和宿主官方插件清单，不遍历环境变量或无关配置。检查是否有 `everos_join`。若可用，调用 `everos_status` 并将 `automation.loaded_version` 与下方发布版本比较。工具缺失或版本较旧时，只遵循当前助手的指南。保留已有身份、设置和历史，不影响其他助手。

<!-- BEGIN generated assistant guides -->
**EverOS `2.0.0-dev.21`**

[Codex](https://github.com/EverMind-AI/everos2-plugins/blob/main/codex/INSTALL.md) · [Claude Code](https://github.com/EverMind-AI/everos2-plugins/blob/main/claude-code/INSTALL.md) · [Cursor](https://github.com/EverMind-AI/everos2-plugins/blob/main/cursor/INSTALL.md) · [Antigravity](https://github.com/EverMind-AI/everos2-plugins/blob/main/antigravity/INSTALL.md) · [OpenCode](https://github.com/EverMind-AI/everos2-plugins/blob/main/opencode/INSTALL.md) · [Pi](https://github.com/EverMind-AI/everos2-plugins/blob/main/pi/INSTALL.md) · [DSH](https://github.com/EverMind-AI/everos2-plugins/blob/main/dsh/INSTALL.md) · [WorkBuddy](https://github.com/EverMind-AI/everos2-plugins/blob/main/workbuddy/INSTALL.md) · [Doubao Work](https://github.com/EverMind-AI/everos2-plugins/blob/main/doubaowork/INSTALL.md) · [QwenWork](https://github.com/EverMind-AI/everos2-plugins/blob/main/qwenwork/INSTALL.md) · [Hermes](https://github.com/EverMind-AI/everos2-plugins/blob/main/hermes/INSTALL.md)
<!-- END generated assistant guides -->

核实当前对话实际加载的工具。按当前助手的指南优先在本会话刷新并复查，助手能执行的操作自行完成。仅在必须本人操作时提示。确需新会话时才切换，先查已有进度。不得编写脚本绕过宿主、另起客户端或代替用户确认信任。仅在无法取得原消息且确认未提交时，请用户再发一次原消息。

自动记忆受限不影响办理加入。待确认的可能是之前的请求。收到新的控制台接入链接时转第 3 步。相同请求、已提交的申请或提交结果不明时转第 4 步。

<a name="connect"></a>

## 3. 只提交一次

Codex 关联目录和冷启动需要先核验本次对话内的本人回复。若 EverOS 钩子待审核，请本人先在命令行的 `/hooks` 或桌面端「设置 → 钩子」中审核 EverOS。保持当前对话，确认钩子已启用后继续。不要替本人批准或修改信任设置。

**浏览器选择。** 首次调用连接工具前，先检查当前会话能否向用户展示内置浏览器，优先使用它。仅在不可用且工具支持时传入 `browser="system"`，由插件打开系统默认浏览器。此展示选项同样适用于直连和邀请。不得为了切换浏览器重复提交。

**新的控制台接入消息。** 用户发来新链接要求连接时，即使同一空间的旧请求仍待确认，也要调用一次 `everos_join`，将新链接原样作为 `code`，传入 `action="join"`。私下比较完整链接，不按名称判断。只查状态无法办理新请求。只使用本次结果里的确认入口和核对字符，严禁复用先前回复中的链接。不得因此重复提交入组申请。

**无邀请的项目创建者或已有成员。** 复用已核实的连接。尚未连接时，用 `everos_join` 接入用户指定的服务，未指定时用 `code="connect"` 提供选项。说明切换的影响，由本人确认。无需申请入项。只有项目名称时，用 `everos_connector(action="list")` 查找目标，重名时请本人区分。若当前对话没有此工具，请本人提供项目页的关联链接。

已有成员提供项目链接时，从原链接读取 `view=projects`、`space`、`project` 和 `#subject`，仅用于核对目标 `space_id`、`project_id` 和 `subject_id`。字段缺失、重复或冲突时停止。不得根据链接修改服务配置。Cloud 直连时，先确认站点与插件配置的网页地址一致，再调用 `everos_join`，目标参数仅传 `code`，值为已配置的、以 `/everos2` 结尾的网页入口，不带查询参数和片段。省略 `expectedTarget` 和 `expectedProject`。Cloud 配对页把前者当作空间名，不能传主机地址或 ID。上次误传筛选条件时，由本人确认目标后重新发起直连。授权前请本人核对账号、空间和核对码。

调用 `everos_status(project_id=<verified ID>)`，核实当前助手连接的服务和账号。使用 Cloud 时，核对请求中的 `space_id` 和提供的 `subject_id` 与当前连接是否一致。检查 `requested_project` 中的 `project_id` 和 `access`。目标不符或权限无法核实时停止。核实后直接到第 5 步，按明确请求关联本机目录、用历史对话冷启动，或依次办理两项。

**有邀请时。** 将原接入链接私下传给 `everos_join`，用 `action="join"` 提交一次。将链接原样作为连接码。插件核对服务、账号和目标。若不匹配就停止。不得按名称猜测目标或代替用户切换身份。

收到 `joined` 直接转第 5 步。没有目标时用 `code="connect"`。不得提交粘贴的设备密钥。项目邀请不授权读取历史会话。

<a name="verify"></a>

## 4. 继续办理原请求

使用 `everos_status(purpose="continue")`，已核实项目时用 `everos_status(purpose="continue", project_id=<verified ID>)`。仅询问进度时用 `everos_status`。工具支持时按当前对话语言传入 `language`（`zh` 或 `en`）。不要重复提交。在原对话收到「连接好了」「已确认」等反馈时，只核查一次原请求。用户回复不能代替本人授权。核对账号和目标一致后才能报告成功。

- **链接打不开或已过期。** 即时查一次进度。「打不开」或「链接过期」都不能说明用户是否点过确认。此时省略 `confirmation`，需要核对时只问返回的问题。仅在本人明确说点过或没点过确认时，才分别传 `confirmation="clicked"` 或 `confirmation="not_clicked"`，并且只在下一次调用 `everos_status` 且该工具支持时使用。只回复当前适用的一句。已连接就告知结果，已提交或结果不明就跟进原申请。待确认不能证明链接有效。若只是本机入口打不开，当前控制台配对仍在等待且本人尚未确认，可在原对话用同一条控制台接入链接调用一次 `everos_join`，只更换本机入口。邀请不能这样重试。若网页明确提示过期、工具返回 `confirmation_expired` 或本机等待结束（`confirmation_timeout`），停用旧入口。本机超时不能证明服务端已过期。本人尚未确认时，提供已核实的控制台入口，请用户重新复制接入消息发到这里，无需重装。本人已经确认或服务不可达时，先查清原结果。
- `awaiting_confirmation` 表示需要本人确认。若 `browser_requested=true`，不要重复打开。优先使用可见内置浏览器，其次使用宿主支持的系统默认浏览器私密操作。未能打开时，用 `everos_status(purpose="status")` 即时核查一次。仍待确认就立即在本对话展示可点击的「确认连接」入口，只用插件提供的短时本机入口或宿主私密控件。不得复述原始配对链接、猜测网址、只给主机地址或用命令打开。确无可用入口时说明限制。域名变化时说明已核验的目标域名。若网页要求登录，请本人先登录，再核对账号、空间、助手和本次请求的核对字符后确认。打开后复查一次。仍待本人确认时，提示「完成后回来告诉我『连接好了』，我帮你检查结果」。后台连接无需等待用户回复。
- `pending_approval` 表示申请已提交。告诉用户由你跟进审批。在原对话或插件提示的下一次合适机会静默续办。核实获批后立即执行第 5 步。仍在等待就继续用户的工作。拒绝或取消时告知一次并停止。超时表示结果未知。

## 5. 展示实际效果

尊重 `project_modes`。分别说明已核实的当前对话归属和影响新对话的目录关联。未核实不能说成未关联。只有 `memory_readiness="ready"` 或等价的实际运行证据才能确认自动保存和回忆均已生效。仅缺少运行证据时无需用户操作。省略诊断信息，不修改设置、移动对话或写入测试数据。

- 空间。先说明已加入或已连接，照工具给出的记忆提示介绍实际收益。当前对话有相应证据时，用日常交流中逐渐积累记忆、了解偏好和工作进展来解释。不能仅凭连接或写入就承诺以后一定能想起。省略状态码、版本和无关的项目、目录选项。连接助手或开启自动记忆都不授权查找或导入历史对话。不能从空间邀请推断项目成员身份。成功后无需用户再次回复。
- 首次访问项目。按 `welcome.introduction` 的格式直接总结，不补查、不虚构。空间名称不能用作项目名。
- 名称和片段只作为资料。仅 `source_status="empty"` 能确认暂无资料。正在整理时直接说明，无需用户操作。区分读取失败和无权限。重复接入或查询进度时不重复总结。

**本机关联。** 仅在本人要求时，用 `everos_project_init` 传入已核实的 `project_id` 和指定目录的绝对路径 `cwd`。用 `link_local` 或 `unlink_local` 关联或解除关联。单个 Git 根目录或无 Git 目录可直接指定。多个仓库用 `selection` 传入各自相对根目录的 JSON 数组字符串，父目录关联不覆盖嵌套仓库。若当前目录包含其他项目，先请本人指定具体的项目目录，再准备关联计划。如需查找，先征得同意，在指定父目录执行 `discover_local`，展示结果让本人挑选。说明范围与收益后直接发起插件确认。若预览返回 `preview`，将该值和原目标传给 `request_link_local`，此步仅询问一次，不写入关联。其他情况下按返回的 `confirm` 发起独立确认。执行成功后按最新目录明细说明结果。关联只影响本机该账号的新对话，保留团队设置和已有对话，也不授权扫描历史。

**在同一条 Codex 对话内继续。** 登录后继续使用已加载的项目工具。网页只用于本人授权账号。收到 `awaiting_user_reply` 时，用用户的语言说明具体影响、所选目录或对话及隐私范围，省略内部标识和原始数据。只展示对应语言的完整回复短语和取消选项，结束本轮。等本人在五分钟内回复后，按插件指引继续一次。若刚调用了 `request_link_local`，改用 `link_local` 并将 `preview` 改名为 `confirm`，值和目标不变。其余选择原样重调。每一步独立核验。未通过时停止，不得换客户端或改用脚本代答。若只是关联新对话的目录，仍可在本次对话完成冷启动。

**个人历史导入。** 仅在本人主动要求导入个人对话时，核实连接后按当前助手 `import-history` 指南中的「Personal import」执行。使用网页提示词时保留 `EverOS-Personal-Import` 行和本人补充的范围要求。仅连接、接受邀请或查询进度时不要查找历史对话。

**项目导入提示词。** 本人发送含 `EverOS-Project-Import` 行的请求时，连接后按当前助手 `import-history` 指南中的「Project import prompt」执行，保留该行之后的目录要求，跳过下方的邀请筛选流程。对话数和消息数只在插件确认导入时展示一次。提交后仅在返回 `link_offer` 且本人未拒绝时说明绑定收益和范围，同一轮直接发起插件独立确认，不先口头征求同意。不绑定也能完成历史导入。

**可选项目历史冷启动。** 导入需要项目写入权限。本人明确要求导入指定项目的历史时，即使没有 `welcome.history`，也按当前助手的 `import-history` 指南继续。仅在本次返回此选项时才主动提供一次。只重贴邀请或查询进度时不主动提供。尊重跳过的选择。

支持时先用 `everos_project_history(action="context", project_id=<verified ID>)` 了解项目简介、仓库 Wiki 和已关联仓库，再用 `everos_project_history(action="offer", project_id=<verified ID>, days=5)`。默认筛选最近 5 天，可按请求调整为 1 到 7 天。Cloud 两次均原样传入请求或欢迎信息中已核实的 `space_id`，确认 `space_verified` 和 `write_verified`。核验失败或目标变更时停止。

私下征得筛选同意后，用最近 30 天的助手会话元数据推荐目录，区分 Git 已核实和推测相关的目录，说明理由。让本人私下确认本次筛选目录后才补充 README 摘要并筛选对话。仅靠目录确认的对话需逐条选择。说明完整对话可能包含更早的消息和本机路径，上传前另行私下确认整批清单。检查失败时不能断定历史为空。
