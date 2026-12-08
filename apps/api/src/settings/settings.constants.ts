/** system_settings 的已知键与默认值（设计 05 §6.8 种子口径）。 */
export const SETTING_KEYS = {
  registration: "registration",
  uploadMaxMb: "upload.max_mb",
  crawlWhitelist: "crawl.whitelist",
  publicRequireApproval: "public.require_approval",
  retentionDays: "retention.days",
  graphCrossSpace: "graph.cross_space",
  appMinVersion: "app.min_version",
  pushEnabled: "push.enabled",
} as const;

export const SETTING_DEFAULTS = {
  registration: "closed" as const,
  uploadMaxMb: 100,
  crawlWhitelist: [] as string[],
  publicRequireApproval: true,
  retentionDays: 30,
  graphCrossSpace: false,
  appMinVersion: "1.0.0",
  pushEnabled: false,
};

/** 注册开关当前仅 closed/open 有语义；invite 走邀请链路，不依赖该开关。 */
export const REGISTRATION_VALUES = ["closed", "open"] as const;
export type RegistrationValue = (typeof REGISTRATION_VALUES)[number];

export const UPLOAD_MAX_MB_LIMIT = 500;
export const RETENTION_DAYS_LIMIT = 365;
export const CRAWL_WHITELIST_LIMIT = 50;

/** multer 硬上限：高于任何可配置值，超限仍由 prepareUpload 按当前设置报业务 413。 */
export const ABSOLUTE_UPLOAD_MAX_BYTES = (UPLOAD_MAX_MB_LIMIT + 12) * 1024 * 1024;