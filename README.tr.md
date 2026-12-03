# MyDebug Server

[English](README.md)

Sunucularınızı VS Code'da tek bir görünümden çalıştırın, debug edin, yeniden başlatın ve izleyin; IntelliJ IDEA'daki
Services penceresi ve uygulama sunucusu çalıştırma yapılandırmaları gibi.

Bir sunucu şunlardan biridir:

| Tür | Ne başlatır |
|---|---|
| `tomcat` | Web uygulamalarınız (`.war` ya da açılmış klasör) yüklenmiş Apache Tomcat |
| `npm` | `package.json` içindeki bir betik; npm, yarn, pnpm ya da bun ile |
| `java` | Çalıştırılabilir jar (Spring Boot vb.) ya da bir main sınıfı |
| `command` | Herhangi bir komut satırı: `mvn spring-boot:run`, `gradlew bootRun`, Python, Docker… |

## Neler var

- **Tek görünüm** (etkinlik çubuğundaki MyDebug Server simgesi): bütün sunucular, durumları, portları ve
  deployment'ları. Her satırda Start, Debug, Restart, Stop, Open in Browser ve Show Console; başlıkta Start All ve
  Stop All.
- **Sunucu başına konsol.** Renkler korunur. Konsolu kapatmak sunucuyu durdurmaz; yeniden açınca o ana kadarki çıktı
  yerindedir. Konsolda Ctrl+C sunucuyu durdurur.
- **Debug**, sunucuyu debugger bekler hâlde başlatır ve VS Code'u bağlar: Java sunucuları
  [Debugger for Java](https://marketplace.visualstudio.com/items?itemName=vscjava.vscode-java-debug) ile, npm
  betikleri yerleşik Node debugger'ı ile.
- **Sunucunun ayağa kalktığını bilir.** Port yanıt verince (ya da çıktıdaki bir satır `readyPattern` ile eşleşince)
  durum *running* olur, istenirse tarayıcı o anda açılır. Port doluysa başlatma reddedilir.
- **Before launch.** `mvn -q -DskipTests package` gibi komutlar her başlatmadan önce çalışır; derleme hata verirse
  sunucu başlatılmaz.
- **Depends on.** Bir sunucu, önce ayakta olması gereken diğerlerini belirtebilir.
- **Gruplar.** Birkaç sunucuyu birlikte başlatıp durdurun.
- **Başlattığı her şeyi durdurur.** Durdurma bütün süreç ağacını sonlandırır; portu tutan sahipsiz `node` ya da
  `java` kalmaz. Tomcat'ten önce düzgün kapanması istenir. Pencere kapanınca sunucular durur.

### Tomcat

- Tomcat klasörünüze **dokunulmaz**. Her sunucu kendi `CATALINA_BASE` klasörüyle çalışır; bu klasör Tomcat'in
  `conf` dosyalarından (varsa sizin `confDir` klasörünüz üstüne yazılarak) kurulur. Aynı Tomcat'i farklı portlarda
  birden çok sunucu paylaşabilir.
- HTTP portu `server.xml`'e yazılır; shutdown portu boş bir porttur.
- Deployment'lar `.war` dosyanızı ya da klasörünüzü gösteren context tanımlarıdır; hiçbir şey kopyalanmaz.
  Uygulamanın kendi `META-INF/context.xml` dosyası (veri kaynakları vb.) korunur.
- Açılmış klasörler `reloadable`'dır: sınıflar değişince Tomcat uygulamayı yeniden yükler. Sağ tık menüsündeki
  **Redeploy** istenince yeniden yükler.
- Tomcat `catalina.bat` ile değil doğrudan `java` ile başlatılır; boşluk ya da özel karakter içeren JVM seçenekleri
  başlatmayı bozamaz.

## Başlarken

Görünümde **Add Server**'a tıklayıp soruları yanıtlayın ya da tam form için **Edit Configurations…** (dişli) açın:
solda sunucular; sağda *Server* (Tomcat klasörü, port, JRE, **VM options**), *Deployment*, *Startup* (ortam
değişkenleri, hazır olma deseni, bağımlılıklar) ve *Before launch* sekmeleri; altta OK, Cancel ve Apply.

Form `.vscode/mydebug-servers.json` dosyasını okur ve yazar. Dosya düz JSON olarak kalır: istediğiniz zaman elle
düzenleyebilir (tamamlama ve açıklamalarla; formdaki *Open as JSON*) ve ekibinizle paylaşmak için commit edebilirsiniz. Örnek
dosya ve bütün seçenekler için [İngilizce README](README.md)'ye bakın.

## Derleme

```
npm install
npm test          # TOMCAT_HOME=<bir Tomcat klasörü> verilirse Tomcat testi de çalışır
npx vsce package --no-dependencies
```

## Lisans

Apache-2.0
