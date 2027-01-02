// Example app: reads and writes one note in its own storage through the App API.
(async function () {
  var api = '/api/apps/hello-app'
  var status = document.getElementById('status')
  var note = document.getElementById('note')
  var me = await (await fetch(api, { credentials: 'same-origin' })).json()
  var workspace = (me.workspaces || [])[0]
  if (!workspace) { status.textContent = 'You have no workspace for this app.'; return }
  var q = '?workspace=' + encodeURIComponent(workspace)
  var got = await fetch(api + '/storage/note' + q, { credentials: 'same-origin' })
  if (got.ok) note.value = (await got.json()).value || ''
  document.getElementById('save').addEventListener('click', async function () {
    var res = await fetch(api + '/storage/note' + q, {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: note.value }),
    })
    status.textContent = res.ok ? 'Saved.' : 'Could not save.'
  })
})()
