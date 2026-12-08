// Must be imported as the very first module in every verification/test entrypoint
// so ESM evaluation sets test env flags before `dotenv/config` or app modules load.
process.env.NODE_ENV = 'test';
process.env.DISABLE_EXTERNAL_NOTIFICATIONS = 'true';

// Clear any production notification credentials inherited from container `.env`
process.env.TELEGRAM_BOT_TOKEN = '';
process.env.TELEGRAM_CHAT_ID = '';
process.env.SMTP_HOST = '';
process.env.SMTP_PORT = '587';
process.env.SMTP_USER = '';
process.env.SMTP_PASS = '';
process.env.SMTP_SECURE = 'false';
process.env.SMTP_FROM = '';
process.env.SMTP_TO = '';

// Ensure hermetic branding & non-demo defaults across all verification suites
process.env.DEMO_MODE = 'false';
process.env.APP_NAME = 'Router Traffic Grapher';
process.env.APP_SHORT_TAG = 'RTG';
process.env.APP_SUBTITLE = 'Network Interface Monitoring';
process.env.APP_AUTHOR = '';
