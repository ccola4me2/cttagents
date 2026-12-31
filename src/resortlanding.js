// The front page of the resort group site (mygrouppage.com), for somebody who arrived without a group's name: what it is, a
// box to open a group by name, and the first things a traveller asks. It is the service's own page and no agency's brand.

function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function renderResortLanding(env) {
  const host = String(env.GROUP_HOST || 'mygrouppage.com').trim() || 'mygrouppage.com';
  const year = new Date().getFullYear();
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>My Group Page: one page for your whole resort group</title>
<meta name="description" content="Your travel advisor builds your group's resort page. Everyone sees the dates, rooms, prices and deadlines in one place, and signs up right there.">
<meta property="og:type" content="website">
<meta property="og:title" content="My Group Page: one page for your whole resort group">
<meta property="og:description" content="Dates, rooms, prices and deadlines in one place, and everyone signs up right there.">
<link rel="icon" type="image/png" sizes="32x32" href="/mgp/icon-32.png">
<link rel="shortcut icon" href="/mgp/favicon.ico">
<link rel="apple-touch-icon" href="/mgp/icon-180.png">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet">
<style>
  :root { --sea: #0b5563; --lagoon: #12a3a4; --sun: #ffb21f; --orange: #e2730f; --ink: #16262c; --soft: #52686f; --line: #dfeaec; --bg: #f3f9f9; --white: #fff; }
  * { box-sizing: border-box; }
  html { scroll-behavior: smooth; }
  html, body { margin: 0; }
  body { font-family: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: var(--ink); background: var(--white); line-height: 1.6; -webkit-font-smoothing: antialiased; }
  a { color: var(--sea); }
  .wrap { max-width: 1040px; margin: 0 auto; padding: 0 1.5rem; }
  header { border-bottom: 1px solid var(--line); }
  .nav { display: flex; align-items: center; min-height: 92px; }
  .nav img { display: block; width: 252px; max-width: 100%; height: auto; }
  @media (max-width: 600px) { .nav img { width: 200px; } }
  .hero { background: linear-gradient(180deg, #e6f6f5, #ffffff); padding: 4rem 0 4.5rem; }
  .hero .wrap { display: grid; grid-template-columns: 1.1fr 0.95fr; gap: 3rem; align-items: center; }
  h1 { font-size: clamp(2.2rem, 4.6vw, 3.4rem); line-height: 1.08; margin: 0 0 1.1rem; font-weight: 800; letter-spacing: -0.025em; color: var(--sea); }
  h1 span { color: var(--orange); }
  .lede { font-size: 1.12rem; color: var(--soft); margin: 0; }
  .finder { background: var(--white); border-radius: 20px; padding: 1.8rem; border: 1px solid var(--line); box-shadow: 0 26px 60px rgba(11, 85, 99, 0.15); }
  .finder h2 { margin: 0 0 0.4rem; font-size: 1.3rem; color: var(--sea); }
  .finder p { margin: 0 0 1.1rem; color: var(--soft); font-size: 0.97rem; }
  .finder form { display: grid; gap: 0.75rem; }
  .field { display: flex; align-items: center; border: 1.5px solid var(--line); border-radius: 12px; background: var(--bg); padding: 0 1rem; min-height: 56px; }
  .field:focus-within { border-color: var(--lagoon); background: var(--white); }
  .field span { color: var(--soft); font-size: 0.95rem; white-space: nowrap; }
  .field input { flex: 1; border: none; background: transparent; font: inherit; font-size: 1.02rem; padding: 0.8rem 0 0.8rem 0.1rem; min-width: 80px; outline: none; color: var(--ink); }
  button { background: var(--orange); color: var(--white); border: none; border-radius: 12px; font: inherit; font-weight: 700; font-size: 1.02rem; min-height: 54px; cursor: pointer; }
  section { padding: 3.5rem 0; }
  section.tint { background: var(--bg); }
  h2.t { font-size: clamp(1.6rem, 3vw, 2.1rem); margin: 0 0 2rem; color: var(--sea); text-align: center; }
  .steps { display: grid; grid-template-columns: repeat(3, 1fr); gap: 1.25rem; }
  .step { background: var(--white); border: 1px solid var(--line); border-radius: 16px; padding: 1.6rem; }
  .step h3 { margin: 0 0 0.4rem; font-size: 1.08rem; color: var(--sea); }
  .step p { margin: 0; color: var(--soft); font-size: 0.97rem; }
  .faq { max-width: 760px; margin: 0 auto; display: grid; gap: 0.8rem; }
  details { background: var(--white); border: 1px solid var(--line); border-radius: 14px; padding: 0 1.3rem; }
  summary { cursor: pointer; font-weight: 700; color: var(--sea); padding: 1.05rem 0; }
  details p { margin: 0 0 1.1rem; color: var(--soft); }
  footer { padding: 2.4rem 0 3rem; text-align: center; color: var(--soft); font-size: 0.86rem; }
  @media (max-width: 860px) { .hero .wrap, .steps { grid-template-columns: 1fr; } .hero { padding: 2.6rem 0 3rem; } }
</style>
</head>
<body>
<header><div class="wrap nav"><a href="/" aria-label="My Group Page home"><img src="/mgp/logo.png" alt="My Group Page" width="252" height="93"></a></div></header>
<section class="hero">
  <div class="wrap">
    <div>
      <h1>One page for your <span>whole group.</span></h1>
      <p class="lede">Your travel advisor builds your group's resort page. Everyone sees the dates, the rooms, the prices and the deadlines in one place, and signs up right there.</p>
    </div>
    <div class="finder" id="find">
      <h2>Visit your group's page</h2>
      <p>Type the name from the link your advisor sent you, or paste the whole link.</p>
      <form id="finder" action="/" method="get">
        <label class="field"><span>${esc(host)}/</span><input id="gname" name="g" placeholder="your-group-name" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="Your group's name"></label>
        <button type="submit">Visit my group page</button>
      </form>
    </div>
  </div>
</section>
<section class="tint">
  <div class="wrap">
    <h2 class="t">How it works</h2>
    <div class="steps">
      <div class="step"><h3>1. Your advisor sets it up</h3><p>The resort, the dates, the room types, the group rates and the payment schedule, entered once.</p></div>
      <div class="step"><h3>2. Share one link</h3><p>It goes out by text, email or Facebook, reads cleanly on a phone and always shows the latest details.</p></div>
      <div class="step"><h3>3. Everyone signs up there</h3><p>Each traveller registers on the page. Your advisor confirms the rooms and keeps track of the deadlines.</p></div>
    </div>
  </div>
</section>
<section>
  <div class="wrap">
    <h2 class="t">Questions</h2>
    <div class="faq">
      <details><summary>Do I pay on the page?</summary><p>No. Signing up does not charge anything and the page does not take card details. Your advisor tells you how and when to pay.</p></details>
      <details><summary>Who is behind my group's page?</summary><p>A travel advisor. Each page shows the name and contact details of the advisor who runs that group.</p></details>
      <details><summary>Can I share the page with friends and family?</summary><p>Yes. Anyone with the link can see the trip and sign up.</p></details>
    </div>
  </div>
</section>
<footer><div class="wrap">&copy; ${year} My Group Page. Group pages are published by travel advisors; each page shows the advisor responsible for that group.<br><a href="/privacy">Privacy</a></div></footer>
<script>
  (function () {
    var f = document.getElementById('finder');
    var i = document.getElementById('gname');
    f.addEventListener('submit', function (e) {
      e.preventDefault();
      var v = (i.value || '').trim().toLowerCase();
      v = v.replace(/^https?:\\/\\//, '').replace(/^[^/]*\\//, '');
      v = v.split(/[/?#]/)[0].replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
      if (v) window.location.href = '/' + v;
      else i.focus();
    });
  })();
</script>
</body>
</html>`;
  return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=600' } });
}
