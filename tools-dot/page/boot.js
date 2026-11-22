// magpie-dot page launcher: hand the frame over to the broker service.
(async () => {
  const said = document.getElementById("said");
  let port = 39311;
  let theme = "light";
  let lang = "zh";
  let service = "";
  try {
    const current = await window.magpie?.ready;
    if (current) {
      theme = current.dark ? "dark" : "light";
      lang = String(current.lang || lang).toLowerCase().startsWith("zh") ? "zh" : "en";
    }
  } catch {}
  try {
    const options = await window.magpie?.options?.get?.();
    const value = Number(options?.port);
    if (Number.isInteger(value) && value > 0 && value < 65536) port = value;
  } catch {}
  try {
    const value = window.magpie?.service;
    if (typeof value === "string" && /^https?:\/\//.test(value)) service = value;
  } catch {}
  if (lang === "zh") document.getElementById("title").textContent = "Dot 任务";
  const query = new URLSearchParams();
  query.set("theme", theme);
  query.set("lang", lang);
  const target = service || `http://127.0.0.1:${port}/`;
  const url = new URL(target, location.href);
  for (const [key, value] of query) url.searchParams.set(key, value);
  setTimeout(() => {
    if (said) said.textContent = `本地 Dot 服务没有在运行（127.0.0.1:${port}）。`;
  }, 5000);
  location.replace(url.href);
})();
