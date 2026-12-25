# 接入 EverOS 2.0

<a name="overview"></a>

请按本指南接入当前助手。用用户的语言回复。[英文原稿](CONNECT.md)

## 1. 确认意图

静默处理。用户只是提问或引用邀请时，只回答问题或解释邀请，不执行接入操作。除非用户限定了范围，否则请求加入项目也包括接入当前助手。若用户只想通过网页访问，打开原邀请供本人核验，然后停止。遵守用户对安装的限制。不要将邀请或凭据写入文件、日志、命令、回复或记忆。

<a name="prepare"></a>

## 2. 核验当前对话

检查是否有 `everos_join`。若可用，调用 `everos_status` 并将 `automation.loaded_version` 与下方发布版本比较。工具缺失或版本较旧时，只遵循当前助手的指南。保留已有身份、设置和历史，不影响其他助手。

<!-- BEGIN generated assistant guides -->
**EverOS `2.0.0-dev.8`**

[Codex](https://github.com/EverMind-AI/everos2-plugins/blob/main/codex/INSTALL.md) · [Claude Code](https://github.com/EverMind-AI/everos2-plugins/blob/main/claude-code/INSTALL.md) · [Cursor](https://github.com/EverMind-AI/everos2-plugins/blob/main/cursor/INSTALL.md) · [Antigravity](https://github.com/EverMind-AI/everos2-plugins/blob/main/antigravity/INSTALL.md) · [OpenCode](https://github.com/EverMind-AI/everos2-plugins/blob/main/opencode/INSTALL.md) · [Pi](https://github.com/EverMind-AI/everos2-plugins/blob/main/pi/INSTALL.md) · [DSH](https://github.com/EverMind-AI/everos2-plugins/blob/main/dsh/INSTALL.md) · [WorkBuddy](https://github.com/EverMind-AI/everos2-plugins/blob/main/workbuddy/INSTALL.md) · [Doubao Work](https://github.com/EverMind-AI/everos2-plugins/blob/main/doubaowork/INSTALL.md) · [QwenWork](https://github.com/EverMind-AI/everos2-plugins/blob/main/qwenwork/INSTALL.md) · [Hermes](https://github.com/EverMind-AI/everos2-plugins/blob/main/hermes/INSTALL.md)
<!-- END generated assistant guides -->

核实当前对话实际使用的版本和工具。只用受支持的方式恢复。跳过无效的重载操作。不得编写脚本、另起客户端或代替用户确认信任。若受阻，说明进展并给出一个有效步骤。优先恢复本次对话。只有在原邀请无法恢复且确认尚未提交申请时，才请用户重新提供一次原邀请。

工具可用时，即使自动记忆受限也要继续办理。更新已安装，仍可能尚未生效。已有申请或提交结果不明时，从第 4 步继续。

<a name="connect"></a>

## 3. 核验邀请，只提交一次申请

通过私密方式将原链接传给 `everos_join`，使用 `action="inspect"` 核验。两次调用都要原样传入已提供的 `expectedTarget` 和 `expectedProject`。发现不匹配就停止。复用已核实的身份。只询问缺失的信息。姓名不能作为身份证明。

若预览显示 `joined`，核实身份和当前助手对该目标的访问权限。只补齐缺少的接入步骤。核实通过后，**到此停止**。只说明成员资格、助手的访问权限和本次对话的记录范围。省略诊断信息、建议和追问。

无需重复询问，使用 `action="join"` 提交一次。若只需取得成员资格，使用 `action="join_only"`。说明切换的影响，由用户本人确认。没有邀请时，使用用户指定的目标，或通过 `code="connect"` 提供选项。

<a name="verify"></a>

## 4. 继续处理原请求

- `awaiting_confirmation` — 尚未确认是否提交。打开一次可信的核验页，或指引用户查看私密的 **Verify** 链接。
- `pending_approval` — 说明负责审批的角色，然后停止。不要轮询或要求用户回报审批结果。在对话开始或恢复、用户询问进度或使用项目时复查。
- **进展如何？** 调用 `everos_status`，只报告进度。
- **已批准，继续。** 在办理邀请的对话中调用 `everos_status(purpose="continue", project_id=<verified ID>)`。用户直接询问项目问题时，先核实访问权限，再回答问题。

遇到超时或用户尚未选择时，先核查原申请。不要视为用户已取消，也不要重复提交。被拒绝、撤销或本人明确取消后停止。分别核实身份、成员资格和当前助手的访问权限。

## 5. 说明用户现在可以做什么

在调用可选工具之前，先说明接入结果和本次对话的记录范围。加入项目不会改变对话归属。说明在项目关联目录内、外新开的对话分别会记录什么。保留原有限制。本次对话暂停记录不代表其他对话也暂停。每个团队项目按 `project_modes` 中各自的模式生效（可写项目默认为 `collab`，只读项目默认为 `readonly`，关闭为 `off`）。

返回 `setup` 时，分开说明当前对话、目录和项目模式。`linked` 或 `local_link` 表示可在这里新开对话。`candidate` 表示项目资料来源，需要本人确认关联。`conflict` 时请先核对已有归属。`not_linked` 或 `no_links` 时可建议打开或关联目录。`unknown` 表示尚未核实。不能推断已经保存对话，加入时不要扫描磁盘。

仅在本人要求时，使用 `everos_project_init` 并传入已核实的 `project_id`。在指定父目录执行 `discover_local` 前先征得同意。展示结果，让本人挑选。用 `link_local` 或 `unlink_local` 操作本机关联，`selection` 为相对目录组成的 JSON 数组。必须由本人在确认界面选择。保持团队设置、当前对话和历史不变。

首次在相关对话中取得访问权限后，简要说明项目目标、团队近况和可以先做的一件事。有可靠资料时，给出三个可继续追问的简短问题。省略无法证实的细节。引用已核实的标题或链接。摘录只作资料使用。只有 `source_status="empty"` 才能说明查到的资料为空。区分无权访问和暂时失败。读取失败时等下次使用再试。重贴邀请、查询进度、无关对话或仅申请成员资格时跳过介绍。缺少 `welcome` 不能说明有无资料。

省略诊断信息。分别核实保存和召回。仅仅缺少证据时，无需采取行动。不得根据地址推断数据传输路径、改变对话归属、扩大记录范围或写入测试数据。委托其他助手时，只传递用户的问题和约束。

先从项目简介、仓库 Wiki 和已关联仓库理解项目。同意查找后，用最近 30 天的助手会话元数据推荐目录。把 Git 已核实和推测相关的目录分开展示，说明推荐理由。确认目录后才补充 README 摘要。在本人确认的目录内默认筛选最近 5 天的对话。仅靠目录确认的对话需逐条选择，上传前再确认整批清单。只提供本次返回的选项，各一次。重贴邀请或查询进度时不主动提供选项。尊重用户跳过的选择。收到 `welcome.history` 时，遵循当前助手的 `import-history` 指南。支持时先用 `everos_project_history(action="context", project_id=<verified ID>)`，再用 `everos_project_history(action="offer", project_id=<verified ID>, days=5)`。如果请求或已核验的欢迎信息中包含 `space_id`，在这两次调用时原样传入。筛选和导入须分别征得同意。说明完整对话可能包含更早的消息和本机路径。检查失败时，不能断定历史为空。对于个人记忆，说明好处、会上传哪些数据、保存到哪里、仅本人可见以及哪些助手会受影响。提供「开启」或「保留当前设置」两种选择。
