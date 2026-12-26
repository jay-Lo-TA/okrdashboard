export default function Forbidden() {
  return (
    <main
      style={{ padding: "15vh 24px", textAlign: "center", color: "#192923" }}
    >
      <h1>无权访问此页面</h1>
      <a style={{ color: "#176554" }} href="/dashboard?view=canvas">
        返回看板
      </a>
    </main>
  );
}
