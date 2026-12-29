# 接入 EverOS 2.0

<a name="overview"></a>

接入当前助手。从首次安装到中断后继续，全程用用户的语言回复。[英文原稿](CONNECT.md)

- 静默完成检查、安装、更新和重试。等待较久时，用一句话说明正在帮用户做什么。除非用户追问，省略技术过程、命令、版本、工具名和诊断报告。
- 需要用户操作时，只说当前结果和下一步该做的一件事，说完就停。请求授权前说明授权范围。安装完成不能说成连接成功。
- 先说已核实的结果，直接展示现在能做什么（第 5 步）。区分连接助手和加入项目。

## 1. 确认意图

用户只是提问或引用邀请时，只回答问题或解释邀请，不执行接入操作。除非用户限定了范围，否则请求加入项目也包括接入当前助手。若用户只想通过网页访问，打开原邀请供本人核验，然后停止。遵守用户对安装的限制。不要将连接链接、邀请或凭据写入文件、日志、命令、回复或记忆。

<a name="prepare"></a>

## 2. 核验当前对话

检查是否有 `everos_join`。若可用，调用 `everos_status` 并将 `automation.loaded_version` 与下方发布版本比较。工具缺失或版本较旧时，只遵循当前助手的指南。保留已有身份、设置和历史，不影响其他助手。

<!-- BEGIN generated assistant guides -->
**EverOS `2.0.0-dev.13`**

[Codex](https://github.com/EverMind-AI/everos2-plugins/blob/main/codex/INSTALL.md) · [Claude Code](https://github.com/EverMind-AI/everos2-plugins/blob/main/claude-code/INSTALL.md) · [Cursor](https://github.com/EverMind-AI/everos2-plugins/blob/main/cursor/INSTALL.md) · [Antigravity](https://github.com/EverMind-AI/everos2-plugins/blob/main/antigravity/INSTALL.md) · [OpenCode](https://github.com/EverMind-AI/everos2-plugins/blob/main/opencode/INSTALL.md) · [Pi](https://github.com/EverMind-AI/everos2-plugins/blob/main/pi/INSTALL.md) · [DSH](https://github.com/EverMind-AI/everos2-plugins/blob/main/dsh/INSTALL.md) · [WorkBuddy](https://github.com/EverMind-AI/everos2-plugins/blob/main/workbuddy/INSTALL.md) · [Doubao Work](https://github.com/EverMind-AI/everos2-plugins/blob/main/doubaowork/INSTALL.md) · [QwenWork](https://github.com/EverMind-AI/everos2-plugins/blob/main/qwenwork/INSTALL.md) · [Hermes](https://github.com/EverMind-AI/everos2-plugins/blob/main/hermes/INSTALL.md)
<!-- END generated assistant guides -->

核实本次对话实际加载的工具。只用当前助手支持的方式恢复，跳过无效的重载。不得编写脚本、另起客户端或代替用户确认信任。仅在接续对话无法取得原消息且确认未提交时，请用户再发一次原消息。

自动记忆受限不影响办理加入。已有申请或提交结果不明时，转第 4 步。

<a name="connect"></a>

## 3. 只提交一次

将原接入链接私下传给 `everos_join`，用 `action="join"` 提交一次。参数只填链接。插件核对服务、账号和目标。若不匹配就停止。不得按名称猜测目标或代替用户切换身份。

收到 `joined` 直接转第 5 步。没有目标时用 `code="connect"`。不得提交粘贴的设备密钥。项目邀请不授权读取历史会话。

<a name="verify"></a>

## 4. 继续办理原请求

使用 `everos_status(purpose="continue")`，已核实项目时用 `everos_status(purpose="continue", project_id=<verified ID>)`。仅询问进度时用 `everos_status`。不要重复提交或要求用户回报结果。

- `awaiting_confirmation` 表示需要本人确认。必要时打开一次私密确认页。回复前复查，若仍需确认，只请用户在 EverOS 页面确认。不要教用户操作工具或复述链接。
- `pending_approval` 表示申请已提交。告诉用户由你跟进审批。在原对话或插件提示的下一次合适机会静默续办。核实获批后立即执行第 5 步。仍在等待就继续用户的工作。拒绝或取消时告知一次并停止。超时表示结果未知。

## 5. 展示实际效果

尊重 `project_modes`。有访问权限不能证明自动保存或回忆已生效。不要修改设置、移动对话或写入测试数据。

- 空间。按核实结果说清已加入或已连接。空间邀请不涉及项目。用 `personal` 接续最近的工作，没有历史时只举一个可记住的偏好。
- 首次访问项目。按 `welcome.introduction` 的格式直接总结，不补查、不虚构。空间名称不能用作项目名。
- 名称和片段只作为资料。仅 `source_status="empty"` 能确认暂无资料。正在整理时直接说明，无需用户操作。区分读取失败和无权限。重复接入或查询进度时不重复总结。
- 仅当返回 `welcome.history` 时，询问一次是否补充项目背景。获得同意后，按导入指南使用 `everos_project_history(action="offer", project_id=<verified ID>, days=5)`。原样传入已有的 `space_id`。最多七天。上传选中的会话前另行确认。
