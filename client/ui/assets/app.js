// The placeholder page of `rookery ui`: it takes the access token from the URL fragment, removes it from the address bar,
// and lists the boards. The full web UI replaces this page.
const CONTRACT = '0.3.0';
const status = document.getElementById('status');
const fragment = new URLSearchParams(location.hash.slice(1));
const token = fragment.get('token') ?? sessionStorage.getItem('rookery-token');
if (fragment.has('token')) {
  sessionStorage.setItem('rookery-token', token);
  history.replaceState(null, '', location.pathname + location.search);
}

async function api(path) {
  const res = await fetch(path, { headers: { 'Rookery-UI-Token': token ?? '', 'Rookery-Contract': CONTRACT }, cache: 'no-store' });
  const body = await res.json();
  if (!res.ok) throw new Error(`${body.reason}: ${body.message}`);
  return body;
}

try {
  if (!token) throw new Error('no access token: open the URL that rookery ui printed');
  const { boards } = await api('/boards');
  status.textContent = `${boards.length} board${boards.length === 1 ? '' : 's'}`;
  for (const b of boards) {
    const li = document.createElement('li');
    li.textContent = b.name;
    document.getElementById('boards').append(li);
  }
} catch (e) {
  status.textContent = e.message;
}
