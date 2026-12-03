# MyDebug Server

[Türkçe](README.tr.md)

Run, debug, restart and watch your servers from one view in VS Code, the way the Services window and the application
server run configurations work in IntelliJ IDEA.

A server is one of:

| Type | What it starts |
|---|---|
| `tomcat` | Apache Tomcat with your web applications (`.war` files or exploded folders) deployed to it |
| `npm` | A script of a `package.json`, with npm, yarn, pnpm or bun |
| `java` | A runnable jar (Spring Boot and the like) or a main class |
| `command` | Any command line: `mvn spring-boot:run`, `gradlew bootRun`, Python, Docker… |

## What you get

- **One view** (the MyDebug Server icon in the activity bar) with every server, its state, port and deployments.
  Start, Debug, Restart, Stop, Open in Browser and Show Console are on each row; Start All and Stop All in the title.
- **A console per server.** Colours are kept. Closing the console leaves the server running; open it again and the
  output so far is still there. Ctrl+C in the console stops the server.
- **Debug** starts the server ready for a debugger and attaches VS Code to it: Java servers through
  [Debugger for Java](https://marketplace.visualstudio.com/items?itemName=vscjava.vscode-java-debug), npm scripts
  through the built-in Node debugger.
- **Knows when the server is up.** The state turns to *running* when the port answers (or when a line of the output
  matches `readyPattern`), and the browser can open at that moment. A start is refused when the port is already taken.
- **Before launch.** Commands such as `mvn -q -DskipTests package` run before every start; a failing build cancels
  the start.
- **Depends on.** A server can name others that must be up first.
- **Groups.** Start and stop several servers together.
- **Stops everything it started.** Stopping ends the whole process tree, so no orphaned `node` or `java` is left
  holding the port. Tomcat is asked to shut down cleanly first. Servers stop when the window closes.

### Tomcat

- Your Tomcat folder is **never modified**. Every server runs with its own `CATALINA_BASE`, built from Tomcat's
  `conf` (plus your own `confDir`, when given), so several servers can share one Tomcat on different ports.
- The HTTP port is written into `server.xml`; the shutdown port is a free one.
- Deployments are context descriptors pointing at your `.war` or exploded folder; nothing is copied. An
  application's own `META-INF/context.xml` (data sources and so on) is kept.
- Exploded folders are `reloadable`: Tomcat reloads the application when its classes change. **Redeploy** in the
  context menu redeploys on demand.
- Tomcat is started directly with `java`, not through `catalina.bat`, so JVM options with spaces or special
  characters cannot break the start.

## Getting started

Click **Add Server** in the view and answer the questions, or open **Edit Configurations…** (the gear) for the
full form: the servers on the left; on the right the tabs *Server* (Tomcat home, port, JRE, **VM options**),
*Deployment*, *Startup* (environment variables, ready pattern, dependencies) and *Before launch*, with OK, Cancel
and Apply.

The form reads and writes `.vscode/mydebug-servers.json`. That file stays plain JSON: edit it by hand whenever you
like (with completion and descriptions; *Open as JSON* in the form) and commit it to share with your team.

```json
{
  "servers": [
    {
      "name": "Backend",
      "type": "tomcat",
      "home": "C:/tools/apache-tomcat-10.1.34",
      "port": 8080,
      "vmArgs": "-Xmx1g -Dspring.profiles.active=dev",
      "beforeLaunch": ["mvn -q -DskipTests package"],
      "deployments": [
        { "path": "${workspaceFolder}/target/shop", "context": "/shop" }
      ]
    },
    {
      "name": "Frontend",
      "type": "npm",
      "cwd": "${workspaceFolder}/web",
      "script": "dev",
      "port": 5173,
      "env": { "API_URL": "http://localhost:8080/shop" },
      "dependsOn": ["Backend"],
      "openBrowser": true
    },
    {
      "name": "Mail service",
      "type": "java",
      "jar": "${workspaceFolder}/mail/target/mail.jar",
      "port": 8090
    },
    {
      "name": "Database",
      "type": "command",
      "command": "docker compose up db",
      "readyPattern": "ready to accept connections"
    }
  ],
  "groups": [
    { "name": "Everything", "servers": ["Database", "Backend", "Frontend"] }
  ]
}
```

### Options

Every type: `name`, `type`, `cwd`, `env`, `envFile`, `port`, `url`, `readyPattern`, `openBrowser`, `beforeLaunch`,
`dependsOn`, `startTimeout`.

| Type | Options |
|---|---|
| `tomcat` | `home`, `deployments` (`path`, `context`, `reloadable`), `vmArgs`, `javaHome`, `confDir`, `debugPort`, `shutdownPort` |
| `npm` | `script` (default `start`), `args`, `packageManager` (default: by lock file) |
| `java` | `jar` or `mainClass` + `classpath`, `vmArgs`, `args`, `javaHome`, `debugPort` |
| `command` | `command`, `debugCommand` (used when started with Debug) |

Variables: `${workspaceFolder}`, `${userHome}`, `${name}`, `${port}`, `${debugPort}`, `${env:NAME}`.

The JDK is the server's `javaHome`, then the setting `mydebugServer.javaHome`, the default runtime of the Java
extension, `JAVA_HOME`, and finally `java` on the PATH.

For a `command` server, Debug attaches when the process prints the JVM's or Node's own "listening" line. Put the
debug options in `debugCommand`, for example
`mvn spring-boot:run -Dspring-boot.run.jvmArguments=-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=5005`.

## Building

```
npm install
npm test          # TOMCAT_HOME=<a Tomcat folder> also runs the Tomcat test
npx vsce package --no-dependencies
```

## License

Apache-2.0
