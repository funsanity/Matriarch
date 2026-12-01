/** 项目代码 / 类型名 / 语言名的格式规则（目录路由与 xlsx 导入共用）。 */
export const PROJECT_CODE_RE = /^[a-zA-Z0-9_-]{1,40}$/;
export const PROJECT_NAME_MAX = 80;
/** 类型名、语言名：去首尾空白后 1–40 字。 */
export const CATALOG_NAME_MAX = 40;
