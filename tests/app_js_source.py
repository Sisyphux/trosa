"""Reads the split app scripts in the same order as app/static/index.html."""

from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
APP_SCRIPTS = (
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
)


def read_app_js() -> str:
    static = ROOT / 'app' / 'static'
    return '\n'.join((static / name).read_text(encoding='utf-8') for name in APP_SCRIPTS)
