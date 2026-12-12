# omp-pwsh7

为 omp agent 提供 PowerShell 7 执行能力的扩展：一次 call 在 session 里运行命令，长跑命令可以转为 job。

## Language

**Call**:
模型对 `pwsh` 工具的一次调用，带 command 与可选参数。
_Avoid_: request, invocation, tool use

**Session**:
一个驻留的 PowerShell 进程及其状态（变量、模块、位置）；**Call** 在 **Session** 上运行。
_Avoid_: shell, terminal, instance（当指 session 时）

**One-shot session**:
只服务一次 **Call**、命令结束即被丢弃的 **Session**。
_Avoid_: transient session, temp shell

**Named instance**:
有名字、可跨 **Call** 复用的 **Session**；名字在首次使用时钉死 cwd。
_Avoid_: persistent session, named shell, pool entry

**Runner**:
承载一个 **Session** 的 PowerShell 子进程及其行协议。
_Avoid_: server, daemon, host process

**Holder**:
当前占用一个 **Named instance** 的 **Call** 或 **Job**。
_Avoid_: owner, lock user

**Job**:
转后台继续运行的命令，有自己的 id、状态与保留输出；settle 后以 follow-up 投递结果。
_Avoid_: task, background process, async command

**Job record**:
一个 **Job** 的运行时记录（状态、输出、退出码、所属 **Session**）；**Job** 是身份，record 是当前事实。
_Avoid_: job object, snapshot

**Job status**:
**Job record** 的生命周期字段：running / completed / failed / killed；timed out 与 died 是 failed 的细分，见 **Outcome**。
_Avoid_: state（当指 job status 时）

**Outcome**:
一次 **Call** 或 **Job** 的单一终态：running / steered / cancelled / timedOut / dead / failed / killed / completed；**Card** 与面向模型的文本都从它派生。
_Avoid_: result state, flag bag

**Runtime**:
持有 **Job record** 并负责列表、等待、取消与投递的模块；分 private（扩展自持）与 host-backed（宿主异步 job 管理器）两种。
_Avoid_: manager, backend, provider

**Delivery**:
一个已 settle 的 **Job** 的结果如何送达模型：private **Runtime** 发 aside，host-backed 由宿主投递。
_Avoid_: notification, callback

**Steer**:
用户在 **Call** 运行期间发来消息，使该 **Call** 转为 **Job** 并结束前台等待。
_Avoid_: interrupt, cancel（cancel 是另一件事）

**Intent**:
**Call** 声明的 2-6 词现在分词短语，用作 **Card** 标题与 **Job** 标签。
_Avoid_: title, summary, description

**Card**:
一次 **Call** 在 TUI 里的渲染结果：标题、命令、状态行、输出。
_Avoid_: view, panel, UI block