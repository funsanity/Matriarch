const EAR_L = 'M174 142C144 119 99 125 76 153C56 177 56 215 64 255C73 302 98 345 132 354C157 361 180 344 194 316L210 196L174 142Z';
const EAR_R = 'M338 142C368 119 413 125 436 153C456 177 456 215 448 255C439 302 414 345 380 354C355 361 332 344 318 316L302 196L338 142Z';
const HEAD = 'M256 88C195 88 158 126 158 187C158 245 180 285 209 313C219 323 224 336 224 351V392C224 412 236 424 256 424C276 424 288 412 288 392V351C288 336 293 323 303 313C332 285 354 245 354 187C354 126 317 88 256 88Z';

/** assets/logo/matriarch-logo.svg 内联版；墨色部分随主题变化（currentColor），描边与眼睛为主色。
 *  每个形状先画带描边的一层、再盖一层纯填充，只露出外侧半条描边（等同 paint-order: stroke）。 */
export function Logo({ size = 28, title = 'Matriarch' }: { size?: number; title?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 512 512" fill="none" xmlns="http://www.w3.org/2000/svg" role="img" aria-label={title} className="mx-logo">
      {[EAR_L, EAR_R, HEAD].map((d) => (
        <g key={d.slice(0, 8)}>
          <path d={d} fill="currentColor" stroke="#159BFF" strokeWidth={16} strokeLinejoin="round" />
          <path d={d} fill="currentColor" />
        </g>
      ))}
      <circle cx="211" cy="239" r="10" fill="#159BFF" />
      <circle cx="301" cy="239" r="10" fill="#159BFF" />
    </svg>
  );
}
