# auth 认证模块

## 功能
微信 OAuth 登录、扫码登录、飞书 OAuth 授权、短信/邮箱验证码登录、密码注册与密码登录（含登录防刷）、用户管理、飞书消息接收。

## 对外接口（路由）
- `GET /api/auth/wechat/login` — 微信授权登录
- `GET /api/auth/wechat/callback` — 微信回调
- `GET /api/auth/wechat/login/scan` — 生成扫码登录二维码
- `GET /api/auth/wechat/login/scan/poll` — 扫码轮询
- `POST /api/auth/oauth/store` — 「分享到微信再授权」：H5 网页授权成功后按 state 回传 token（OAuthBridgeController）
- `GET /api/auth/oauth/result` — 「分享到微信再授权」：App 轮询领取 token（OAuthBridgeController）
- `POST /api/auth/logout` — 登出
- `POST /api/auth/refresh` — 滑动续期（2026-12-24）：当前 token 有效且未撤销时签发新 JWT（保留 id/openid/nickname、新 jti、30 天有效期）；无 token / 无效 / 过期 / 已撤销 → 401；旧 token 不写黑名单（并发在途请求仍可能携带）自然过期
- `POST /api/auth/sms/send` — 发送短信验证码
- `POST /api/auth/sms/login` — 短信验证码登录
- `POST /api/auth/bind/phone` — 绑定手机号
- `POST /api/auth/email/send` — 发送邮箱验证码
- `POST /api/auth/email/login` — 邮箱验证码登录
- `POST /api/auth/bind/email` — 绑定邮箱
- `POST /api/auth/bind/wechat` — 通过邮箱或手机号验证码证明归属后绑定微信（前端当前仅邮箱入口）
- `POST /api/auth/register` — 密码注册（注册即登录；账号已设密码时 409；验证码通过后计入注册频控，900s 内 5 次上限，超限 429）
- `POST /api/auth/password/login` — 密码登录（仅同账号维度防刷，15 分钟内失败达阈值返回 429，不降级验证码）
- `GET /api/auth/feishu/callback` — 飞书 OAuth 回调
- `GET /api/users/me/subscription` — 查询订阅状态
- `POST /api/users/me/subscription` — 订阅/取消
- `POST /api/internal/push-feishu` — 内部飞书推送
- `GET /api/users/me` — 用户信息
- `POST /api/internal/feishu-message` — 飞书群消息接收

## 核心文件
- `controller.ts` — AuthController（微信登录/登出）
- `scanLoginController.ts` — ScanLoginController（扫码登录）
- `oauthBridgeController.ts` — OAuthBridgeController（「分享到微信再授权」桥接，复用 scan_login_states 表 + 内存 fallback）
- `feishuAuthController.ts` — FeishuAuthController（飞书授权/订阅）
- `userController.ts` — UserController（用户管理）
- `feishuMessageController.ts` — FeishuMessageController（飞书消息、OCR及AI处理状态入库）
- `SmsAuthController.ts` — 短信验证码登录、手机号绑定
- `EmailAuthController.ts` — 邮箱验证码登录、邮箱/微信绑定
- `PasswordAuthController.ts` — 密码注册、密码登录、登录防刷
- `passwordUtils.ts` — scrypt 密码散列（hash/verify/强度校验；异步 + 在途并发上限）
- `loginThrottle.ts` — 登录失败计数与注册频控（均仅账号维度，Redis 优先 + 内存兜底）

## 依赖的 shared 类型
- `shared/utils/jwt` — JWT 签发/验证
- `shared/utils/response` — 统一响应
- `shared/utils/CacheService` — 微信 access_token 缓存
- `core/db` — 数据库连接
- `core/sms/smsCodeStore` — 短信验证码校验
- `core/email/EmailService` — 邮箱格式校验与验证码发送
- `modules/auth/loginThrottle` — 登录失败防刷计数与注册频控

## 跨模块依赖
- `modules/monitor/HotKeywordDetectorService` — 热词检测（飞书消息处理用）

## 开发注意事项
- JWT 签发需要 `JWT_SECRET` 环境变量
- JWT 有效期统一常量 `JWT_TTL_SECONDS`（`shared/utils/jwt.ts`，2026-12-24 起 30 天；原 7 天）：所有签发点 exp、Cookie Max-Age、`tokenBlacklist.MAX_BLACKLIST_TTL_SECONDS` 上限均引用该常量，禁止再写死 `7 * 24 * 3600`（否则登出黑名单 7 天过期后 30 天 token 会“复活”）
- 扫码登录使用微信临时二维码
- 飞书绑定需要 `FEISHU_APP_ID` / `FEISHU_APP_SECRET`
- **微信 API 调用必须使用原生 `fetch`**，禁止用 `sessionFetch`（自定义 https.Agent keepAlive 会导致 HTTP 412）
- **本地降级模式**：PostgreSQL 不可用时，`ScanLoginController` 自动 fallback 到内存 Map 存储 state，与 CacheService 的 dual-write 策略一致
