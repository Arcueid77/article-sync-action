# 博客园、DEV、CSDN 和掘金

博客园使用 MetaWeblog，DEV 使用 Forem API。CSDN 和掘金用各自的 Markdown 编辑器和创作后台。四个平台都支持 `plan`、`verify`、`draft` 和 `apply`。线上操作需要核对指定账号。

## 配置 GitHub Actions

作者填写到仓库的 Actions variables，令牌和登录态填写到 Actions secrets。

| 平台 | 作者变量 | Secret | 作者变量对应的值 |
| --- | --- | --- | --- |
| 博客园 | `CNBLOGS_AUTHOR` | `CNBLOGS_ACCESS_TOKEN` | 博客地址中 `www.cnblogs.com/` 后的名称 |
| DEV | `DEVTO_AUTHOR` | `DEVTO_API_KEY` | DEV 用户名 |
| CSDN | `CSDN_AUTHOR` | `CSDN_STORAGE_STATE` | CSDN ID |
| 掘金 | `JUEJIN_AUTHOR` | `JUEJIN_STORAGE_STATE` | 个人页 `/user/` 后的数字 ID |

博客园从[博客设置](https://i.cnblogs.com/settings#enableServiceAccess)开启 MetaWeblog 并获取访问令牌。如果 MetaWeblog 登录名和博客名不同，设置 `CNBLOGS_LOGIN`。DEV 的 API Key 在[账号扩展设置](https://dev.to/settings/extensions)生成。

CSDN 和掘金的登录可以由用户在专用浏览器中完成。带 `--github-repo` 时，登录态直接交给对应 GitHub Secret，终端只显示结果。把示例作者和仓库换成实际身份。

```sh
npm run auth -- --platform csdn --author YOUR_CSDN_ID --github-repo OWNER/CONTENT_REPO
npm run auth -- --platform juejin --author YOUR_JUEJIN_USER_ID --github-repo OWNER/CONTENT_REPO
```

## 预览和发布

`plan` 生成 Markdown 和 HTML 预览。`verify` 核对所属账号、已有稿件和正文。`draft` 保存草稿并重新打开检查。`apply` 发布新稿或更新已绑定的原稿。CSDN 和掘金首次发表时，如果作者后台要求补分类、标签、声明或实名认证，先在创作中心完成该项设置。

图片使用已部署网站或明确允许的公开图片地址。选择未公开的地址时会停在检测步骤。发布后从公开页核对标题、正文、链接、代码块和图片加载，保留每个平台的独立文章记录。系列相邻文章公开后，后续同步会使用相同平台上的文章地址。

源配置的 `stateBranch` 指向调用仓库里现有的状态分支。每个平台在该分支使用独立的 `<platform>-sync-state.json`。已有手工发布的文章用 `mappings.<platform>.<slug>` 绑定，包含 `id` 和可公开核对的 `publicUrl`。CSDN 和掘金还需准确的 `editorUrl`。掘金的 `id` 使用编辑器地址中的草稿 ID。

创建或提交结果不明确时，后续运行根据已记录的 ID 和公开页核对状态。创建尚未取得 ID 时，先在创作中心确认是否已有稿件。

[博客园 MetaWeblog](https://rpc.cnblogs.com/metaweblog/cmt) · [Forem API](https://developers.forem.com/api/v1) · [CSDN 创作中心指南](https://gitcode.csdn.net/6aa0d19d1a35784c842039e8.html) · [掘金创作入口](https://juejin.cn/editor/drafts/new)
