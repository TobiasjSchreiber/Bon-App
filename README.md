# Bon-Kamera Standalone Server

Diese Version der Bon-Kamera ist als eigenständiger (Standalone) Server programmiert. Sie ermöglicht es, ein mobiles Endgerät (z. B. Smartphone/Tablet) im lokalen WLAN als Kamera-Station zu nutzen, um Fotos direkt über das Netzwerk an einen ESC/POS-kompatiblen Thermo-Bondrucker zu senden.

---

## 🚀 Features

- **Dashboard (Port `3010`):** Zur Konfiguration der Drucker-IP, Papierbreite (in mm), DPI, Verwaltung von Log-Protokollen und zum Senden von Test-Bons.
- **Kamera-Interface (Port `3011`):** Bietet eine vollwertige Live-Vorschau mit verschiedenen Bildfiltern (Normal, Negativ, Spiegel-Zwilling, Fisheye-Wölbung) und Raster-Algorithmen (Atkinson, Floyd-Steinberg, Sierra Lite).
- **Dithering & Dot-Gain Korrektur:** Die Bildvorverarbeitung im Backend entspricht exakt dem Algorithmus der Haupt-App (Schärfungsfilter und Reduzierung des Helligkeits-Grenzwerts auf `< 10` zur Berücksichtigung der Dot-Gain-Bildschirmvorschau), was scharfe Druckergebnisse garantiert.

---

## 🛠️ Installation & Setup

1. **Abhängigkeiten installieren:**
   Öffne ein Terminal im Ordner `bon-kamera-standalone` und installiere die benötigten Node.js-Pakete:
   ```bash
   npm install
   ```

2. **Kamera-Sicherheitshinweis (Wichtig!):**
   Der Server läuft rein über HTTP. Die `getUserMedia`-API (Kamera-Vorschau) wird von modernen Webbrowsern aus Sicherheitsgründen **ausschließlich** im sicheren Kontext (`localhost` oder `HTTPS`) freigegeben.
   - Wenn du die Kamera auf demselben Gerät testest, auf dem der Server läuft (`http://localhost:3011`), funktioniert sie einwandfrei.
   - Wenn du mit einem externen Smartphone im WLAN zugreifst, blockieren Browser standardmäßig den Kamera-Zugriff. Um dies zu umgehen, musst du entweder HTTPS aktivieren oder im Browser des Mobilgeräts (z. B. in Chrome unter `chrome://flags/#unsafely-treat-insecure-origin-as-secure`) die IP des Servers freigeben.

3. **Konfiguration anpassen:**
   Die Grundeinstellungen liegen in `config.json`. Du kannst sie entweder direkt bearbeiten oder zur Laufzeit über das Web-Dashboard anpassen:
   ```json
   {
     "printerIp": "192.168.178.176",
     "printerPort": 9100,
     "paperWidthMm": 80,
     "printerDpi": 203,
     "dashboardPort": 3010,
     "cameraPort": 3011,
     "dashboardPassword": "admin"
   }
   ```

---

## 🏁 Server starten

Du kannst den Server über das bereitgestellte Startskript oder direkt über Node starten:

- **Unter Windows (mit Auto-Installation):**
  Führe einfach die Datei `start_standalone.bat` im Ordner `bon-kamera-standalone` aus.
  
- **Manuell über das Terminal:**
  ```bash
  npm start
  ```

Sobald der Server läuft, kannst du auf die Webseiten zugreifen:
- **Kamera-Interface:** `http://<DEINE-SERVER-IP>:3011`
- **Dashboard:** `http://<DEINE-SERVER-IP>:3010`
