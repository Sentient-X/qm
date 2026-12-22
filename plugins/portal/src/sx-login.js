const begin = globalThis.document.getElementById("begin");
const note = globalThis.document.querySelector(".msg");
async function post(action) {
  const response = await fetch("/login/" + action, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.message || "Sign-in expired. Try again.");
  return data;
}
begin.addEventListener("click", async () => {
  begin.disabled = true;
  const link = globalThis.document.createElement("a");
  try {
    const data = await post("begin");
    note.textContent = "Confirm code " + data.code + " in SentientX. This tab will open your agents once approved.";
    link.className = "btn";
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.href = "https://auth.sentientx.io/activate?user_code=" + encodeURIComponent(data.code);
    link.textContent = "Continue to SentientX";
    begin.replaceWith(link);
    let interval = data.interval;
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, interval * 1000 + 300));
      const status = await post("check");
      if (status.ok) {
        globalThis.location.replace(globalThis.location.pathname === "/login" ? "/" : globalThis.location.href);
        return;
      }
      interval = status.interval;
    }
  } catch (error) {
    note.textContent = error.message;
    if (link.isConnected) link.replaceWith(begin);
    begin.disabled = false;
  }
});
