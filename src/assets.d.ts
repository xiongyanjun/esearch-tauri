// Vite 会把图片导入成最终 URL；这里只补最小声明，供 tsc 通过。
declare module "*.png" {
  const src: string;
  export default src;
}
