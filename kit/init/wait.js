// Pots answers this page 503 until its bot runs; another 5xx, or no answer, is Pots or a proxy on the way still coming back.
async function look() {
  const answer = await fetch(location.href, { method: "HEAD", cache: "no-store" }).catch(() => null);
  if (answer && answer.status < 500) location.reload();
  else setTimeout(look, 3000);
}
setTimeout(look, 3000);
