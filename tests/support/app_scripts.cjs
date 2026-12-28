// Reads the split app scripts in the same order as app/static/index.html.
const fs = require('fs');
const path = require('path');

const staticDir = path.join(__dirname, '..', '..', 'app', 'static');
const APP_SCRIPTS = [
  'app.js',
  'app-inbox.js',
  'app-inbox-forms.js',
  'app-today.js',
  'app-customers.js',
  'app-customer-edit.js',
  'app-attachments.js',
  'app-reminders.js',
  'app-settings.js',
  'app-modals.js',
  'app-auth.js',
  'app-overview.js',
  'app-dialogue.js',
  'app-team-memory.js',
];

function readAppScripts() {
  return APP_SCRIPTS.map((name) => fs.readFileSync(path.join(staticDir, name), 'utf8')).join('\n');
}

module.exports = { APP_SCRIPTS, readAppScripts };
