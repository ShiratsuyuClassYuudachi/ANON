import 'dotenv/config';

const isProd = process.env.NODE_ENV === 'production';
const jwtSecret = process.env.JWT_SECRET ?? '';
if (isProd && jwtSecret.length < 32) throw new Error('生产环境 JWT_SECRET 至少 32 字符');

export const config = {
  port: Number(process.env.PORT ?? 4000),
  mongoUri: process.env.MONGO_URI ?? 'mongodb://localhost:27017/anon',
  jwtSecret: jwtSecret || 'dev-only-insecure-secret',
  // 密码哈希成本因子：生产与开发固定 12，仅自动化测试降至 4 以加速套测
  bcryptRounds: process.env.NODE_ENV === 'test' ? 4 : 12,
  uploadDir: process.env.UPLOAD_DIR ?? 'uploads',
  // S3 对象存储：endpoint 为空时回退到本地磁盘（uploadDir）
  s3: {
    endpoint: process.env.S3_ENDPOINT ?? '',
    bucket: process.env.S3_BUCKET ?? 'anon-files',
    region: process.env.S3_REGION ?? 'us-east-1',
    accessKey: process.env.S3_ACCESS_KEY ?? '',
    secretKey: process.env.S3_SECRET_KEY ?? '',
  },
  cronSecret: process.env.CRON_SECRET ?? '',
  // 前端公开地址（通知消息拼接「查看」链接用，如 https://app.example.com；置空不拼链接）
  publicBaseUrl: (process.env.PUBLIC_BASE_URL ?? '').replace(/\/+$/, ''),
  superAdminEmail: (process.env.SUPER_ADMIN_EMAIL ?? '').toLowerCase(),
  // 试用模式账号邮箱：该邮箱 + 任意 ≥8 位密码登录进入独立演示环境；置空禁用
  trialEmail: (process.env.TRIAL_EMAIL ?? 'admin@test.com').toLowerCase(),
  // 舞台报名试演音视频单文件上限（MB），默认 200
  stageAuditionMaxMb: Math.max(10, Number(process.env.STAGE_AUDITION_MAX_MB ?? 200) || 200),
  // 舞台正式交付件单文件上限（MB），默认 500
  stageDeliverableMaxMb: Math.max(10, Number(process.env.STAGE_DELIVERABLE_MAX_MB ?? 500) || 500),
  smtp: {
    host: process.env.SMTP_HOST ?? '',
    port: Number(process.env.SMTP_PORT ?? 587),
    user: process.env.SMTP_USER ?? '',
    pass: process.env.SMTP_PASS ?? '',
    from: process.env.SMTP_FROM ?? '',
  },
  // Web Push（VAPID）：公/私钥未配置时推送渠道静默禁用，不影响其他渠道
  vapid: {
    publicKey: process.env.VAPID_PUBLIC_KEY ?? '',
    privateKey: process.env.VAPID_PRIVATE_KEY ?? '',
    subject: process.env.VAPID_SUBJECT ?? 'mailto:anon@localhost',
  },
  // QQ 机器人通知（QQ 开放平台 Bot API v2）：凭证未配置时 QQ 渠道静默禁用，不影响其他渠道
  qq: {
    appId: process.env.QQ_BOT_APP_ID ?? '',
    appSecret: process.env.QQ_BOT_APP_SECRET ?? '',
    sandbox: process.env.QQ_BOT_SANDBOX === 'true',
  },
  // AI 待办解析（OpenAI 兼容接口，默认 DeepSeek）：apiKey 为空时 QQ 群 AI 录单静默禁用
  ai: {
    apiKey: process.env.AI_API_KEY ?? '',
    baseUrl: process.env.AI_BASE_URL || 'https://api.deepseek.com',
    model: process.env.AI_MODEL || 'deepseek-v4-flash',
  },
};
