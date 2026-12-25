# Magpie 0.1.7493 · Windows x64 非官方补丁版

让 MiniMax Code 等客户端重新显示模型已有的 `persistent` 档位。`ultra` 仍仅对 Codex 客户端开放。程序内的版本号仍为 `0.1.7493`，请用下方 SHA-256 区分此构建与官方版。

**适用范围**　这是 Windows x64 的单文件替换包，适合已安装 Magpie 0.1.7493 的用户。程序未经数字签名。发布附件不含账号或个人配置。

## 改了什么

基于 [yetone/magpie v0.1.7493](https://github.com/yetone/magpie/commit/3c971809911df325dc534b789055713937ac2ab9)，在 `internal/provider/codex_levels.go` 的 `codexOnlyLevels` 中仅保留 `ultra`。模型原本没有 `persistent` 时，不会新增该档位。

**档位可见不代表长任务能力已启用。** 补丁保留原有请求转换逻辑。MiniMax Code 通过 Anthropic Messages 接入时，选中该档位不能保证获得 Codex 的持续执行指令、预算和截止时间。未验证真实长任务的执行效果。

## 下载与校验

下载附件 `magpie-0.1.7493-persistent-windows-amd64.exe`，大小为 144,624,128 字节。在下载目录打开 PowerShell 运行以下命令。

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath .\magpie-0.1.7493-persistent-windows-amd64.exe
```

预期 SHA-256 为 `8309D90647982792E7804CFE2100436102EB9AE6472BAE3F50471D66B9D1D67F`。不一致时请勿运行。

## 安装与回滚

1. 等待当前请求结束。从系统托盘完全退出 Magpie，备份安装目录里的 `magpie.exe`。
2. 将校验通过的文件改名为 `magpie.exe`，放到原安装目录。保留原有 `magpie.com` 和配置文件。
3. 启动 Magpie。在安装目录运行 `./magpie.com status --json` 检查网关，运行 `./magpie.com models minimax-code` 查阅支持的档位。必要时重新打开客户端的模型选择器。
4. 自动更新由本机设置控制。若要避免官方更新覆盖补丁，在安装目录运行 `./magpie.com update auto off`，用 `./magpie.com update auto` 确认。关闭后需自行跟进官方安全修复，手动升级也可能覆盖补丁。
5. 要回滚，退出 Magpie，用备份替换 `magpie.exe` 后重新启动。若要恢复自动更新，运行 `./magpie.com update auto on`。

## 验证结果

在测试环境中，同一支持 `persistent` 的模型经本机网关返回以下档位。

| 客户端 | 可选档位 |
| --- | --- |
| MiniMax Code / 普通模型列表 | `low`、`medium`、`high`、`xhigh`、`max`、`persistent` |
| Codex | `low`、`medium`、`high`、`xhigh`、`max`、`ultra`、`persistent` |

已检查 Windows x64 网关重启、模型列表、MiniMax Code 配置同步和更新设置持久化。`internal/provider` 的 `go vet` 及档位相关测试通过。未执行全仓测试。

<details>
<summary>MIT 许可与版权声明</summary>

```text
MIT License

Copyright (c) 2026 yetone

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

</details>
