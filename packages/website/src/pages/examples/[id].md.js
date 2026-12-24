import { briefs, markdown } from "../../briefs.mjs";
export function getStaticPaths() {
  return briefs.map((p) => ({ params: { id: p.id }, props: { p } }));
}
export function GET({ props }) {
  return new Response(markdown(props.p), {
    headers: { "Content-Type": "text/markdown; charset=utf-8" },
  });
}
