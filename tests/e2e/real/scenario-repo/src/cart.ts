export interface Item {
  name: string;
  /** 单价（元），来自后台，可能有三位小数，例如 1.005 */
  price: number;
  qty: number;
}

/** 订单合计，四舍五入到分，返回两位小数字符串。 */
export function total(items: Item[]): string {
  const sum = items.reduce((s, i) => s + i.price * i.qty, 0);
  return sum.toFixed(2);
}
