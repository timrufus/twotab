# TwoTab Privacy Policy

Effective date: December 10, 2026

TwoTab saves web tabs into a local archive so you can close them and reopen them later. This policy explains how the extension handles that data.

## Data the extension uses

When you archive tabs, TwoTab reads their URLs, page titles, pinned state, and window context. Saved collections contain URLs, titles, pinned state, creation dates, ordering information, and internal identifiers. Text and JSON files you choose to import are processed locally and can add saved collections.

TwoTab also stores backup preferences, the time and filename of the latest backup, download identifiers, and information needed to complete or recover archive and backup operations.

The extension does not read page bodies, form inputs, passwords, cookies, or private-window tabs. It does not include analytics, advertising, or tracking SDKs.

## Where data is stored

Saved collections and settings are stored in the browser profile using `chrome.storage.local`. Temporary operation information is stored using `chrome.storage.session`. TwoTab does not use browser storage synchronization and does not provide an account or cloud-sync service.

The extension does not send your tab archive or imported file contents to the developer, analytics services, or advertisers. Your data is not sold or used for advertising, creditworthiness, or lending decisions.

Website icons are requested through the browser's built-in favicon resource. TwoTab does not use a third-party favicon provider. Opening a saved link loads that website through your browser in the usual way; that website's own privacy practices then apply.

## Backups and file access

You can export the archive to a JSON file. If you enable automatic backups and grant the optional downloads permission, TwoTab saves timestamped JSON copies in the `TwoTab` subfolder of your browser's downloads folder. It uses download information to track its own backups and reveal the latest saved file.

Backups contain the archived URLs, page titles, pinned state, collection dates, and identifiers. They are ordinary JSON files and are not encrypted by TwoTab. If you share a backup or save it in a folder synchronized by another service, that action may make it available outside this device.

Automatic backups are off by default. You can disable them in the archive page. Disabling backups or revoking download permission does not delete previously saved files.

## Retention and deletion

Saved entries remain in the archive until you remove them, clear the extension's storage, or uninstall the extension. Opening a saved link does not remove its archive entry. Removing the extension deletes its local browser storage.

Exported and automatically downloaded backup files remain on disk until you delete them yourself. Delete any copies you no longer want to retain, including copies you have placed in other folders or services.

## Use of browser API data

Data accessed through browser APIs is used only to provide TwoTab's tab archiving, restoration, and backup features, in accordance with the Chrome Web Store User Data Policy and its Limited Use requirements.

## Support and contact

For questions about this policy, use the project's [GitHub Issues](https://github.com/timrufus/twotab/issues). GitHub handles information you choose to post there under its own privacy policy. Do not attach private tab archives or sensitive URLs to a public issue.

## Changes

If TwoTab's data handling changes, this policy will be updated and its effective date will change. New features that require additional browser permissions will request them through the browser.
