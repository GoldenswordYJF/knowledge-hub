/** 模型出网门禁错误：作业落库用 instanceof 判别。 */
export type GateCode = "MODEL_ROUTE_UNSET" | "MODEL_PROVIDER_DISABLED" | "CLOUD_MODEL_UNAPPROVED";

export class GateError extends Error {
  constructor(readonly code: GateCode, message?: string) {
    super(message ?? code);
    this.name = "GateError";
  }
}