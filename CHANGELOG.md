# Changelog

## 0.2.1

- Fixed: npm arguments containing shell characters such as `|` or `&` were not quoted.
- Fixed: a server removed from the file while running was force-killed after it had already stopped cleanly.
- A failed debugger attach is shown as an error; a deployment `context` that is not text is reported as a configuration problem.

## 0.2.0

- Edit Configurations: a form for the servers (tabs Server, Deployment, Startup, Before launch; OK, Cancel, Apply).
  It reads and writes the same `.vscode/mydebug-servers.json`.
- Roomy fields for VM options and arguments, one option per line if you like.

## 0.1.0

- First version: Tomcat, npm, Java and command servers in one view.
- Start, Debug, Restart, Stop, Redeploy, Open in Browser, a console per server.
- Before-launch commands, dependencies between servers, groups.
- Add Server wizard; configuration in `.vscode/mydebug-servers.json`.
