#include <SoftwareSerial.h>

// ---------------- PINS ----------------
#define red 7
#define green 6
#define trigPin 8
#define echoPin 9
#define dip1 10
#define dip2 11
#define dip3 12
#define dip4 13

// ---------------- ESP ----------------
SoftwareSerial espSerial(2, 3); // RX, TX

// ---------------- WIFI ----------------
const char* SSID = "JUNEC"; // Connect Hotspot Name
const char* PASS = "i3xzm3ic"; //hotspot password
const char* SERVER_IP = "10.91.32.132"; //ipconfig
const int SERVER_PORT = 5001;

// ---------------- VARS ----------------
int binID = 0;
float initialDistance = 0;
unsigned long lastSendTime = 0;
const unsigned long sendInterval = 15000; // 15s

// ================= SETUP =================
void setup() {
  Serial.begin(9600);
  espSerial.begin(9600);   // stable baud

  pinMode(red, OUTPUT);
  pinMode(green, OUTPUT);
  pinMode(trigPin, OUTPUT);
  pinMode(echoPin, INPUT);
  pinMode(dip1, INPUT_PULLUP);
  pinMode(dip2, INPUT_PULLUP);
  pinMode(dip3, INPUT_PULLUP);
  pinMode(dip4, INPUT_PULLUP);

  binID = readBinID();
  Serial.print("Bin ID: ");
  Serial.println(binID);

  // ---- CONNECT WIFI ----
  while (!connectToWiFi()) {
    Serial.println("WiFi retry...");
    digitalWrite(red, HIGH);
    digitalWrite(green, HIGH);
    delay(300);
    digitalWrite(red, LOW);
    digitalWrite(green, LOW);
    delay(700);
  }

  // ---- CALIBRATION ----
  digitalWrite(red, HIGH);
  digitalWrite(green, HIGH);
  delay(1500);

  initialDistance = readUltrasonic();
  Serial.print("Baseline Distance: ");
  Serial.println(initialDistance);

  digitalWrite(red, LOW);
  digitalWrite(green, LOW);

  Serial.println("System Ready");
}

// ================= LOOP =================
void loop() {
  if (millis() - lastSendTime >= sendInterval) {
    long currentDist = readUltrasonic();
    sendDataToServer(currentDist);
    lastSendTime = millis();
  }
}

// ================= BIN ID =================
int readBinID() {
  int b1 = !digitalRead(dip1);
  int b2 = !digitalRead(dip2);
  int b3 = !digitalRead(dip3);
  int b4 = !digitalRead(dip4);
  return (b4 << 3) | (b3 << 2) | (b2 << 1) | b1;
}

// ================= ULTRASONIC =================
long readUltrasonic() {
  digitalWrite(trigPin, LOW);
  delayMicroseconds(2);
  digitalWrite(trigPin, HIGH);
  delayMicroseconds(10);
  digitalWrite(trigPin, LOW);

  long duration = pulseIn(echoPin, HIGH, 30000);
  if (duration == 0) return initialDistance;
  long distance = duration * 0.034 / 2;
  return distance;
}

// ================= AT COMMAND =================
bool sendCommand(String cmd, String expect, unsigned long timeout) {
  espSerial.println(cmd);
  unsigned long t = millis();
  String response = "";

  while (millis() - t < timeout) {
    while (espSerial.available()) {
      char c = espSerial.read();
      response += c;
    }
    if (response.indexOf(expect) != -1) {
      Serial.println("OK: " + cmd);
      return true;
    }
  }

  Serial.println("FAIL: " + cmd);
  Serial.println(response);
  return false;
}

// ================= WIFI =================
bool connectToWiFi() {
  Serial.println("Reset ESP...");
  espSerial.println("AT+RST");
  delay(3000);

  if (!sendCommand("AT", "OK", 3000)) return false;
  delay(500);

  if (!sendCommand("AT+CWMODE=1", "OK", 3000)) return false;
  delay(500);

  String joinCmd = "AT+CWJAP=\"" + String(SSID) + "\",\"" + String(PASS) + "\"";
  if (!sendCommand(joinCmd, "WIFI CONNECTED", 20000)) return false;

  delay(2000);   // VERY IMPORTANT

  // DO NOT VALIDATE CIPMUX (prevents busy p...)
  espSerial.println("AT+CIPMUX=0");
  delay(2000);

  Serial.println("WiFi Connected");
  return true;
}

// ================= SEND DATA =================
void sendDataToServer(long currentDist) {

  float fullness = ((initialDistance - currentDist) / initialDistance) * 100.0;
  if (fullness < 0) fullness = 0;
  if (fullness > 100) fullness = 100;

  if (fullness >= 90) {
    digitalWrite(red, HIGH);
    digitalWrite(green, LOW);
  } else {
    digitalWrite(red, LOW);
    digitalWrite(green, HIGH);
  }

  String json = "{\"binID\":" + String(binID) +
                ",\"initialDistance\":" + String(initialDistance) +
                ",\"fullness\":" + String(fullness,1) + "}";

  String http =
    "POST /data HTTP/1.1\r\n"
    "Host: " + String(SERVER_IP) + "\r\n"
    "Content-Type: application/json\r\n"
    "Content-Length: " + String(json.length()) + "\r\n"
    "Connection: close\r\n\r\n" +
    json;

  // -------- DEBUG --------
  Serial.println("\n========== SENDING ==========");
  Serial.println(json);
  Serial.println("=============================\n");

  // Close any old TCP (ignore response)
  espSerial.println("AT+CIPCLOSE");
  delay(1000);

  // Start TCP
  String startCmd = "AT+CIPSTART=\"TCP\",\"" + String(SERVER_IP) + "\"," + String(SERVER_PORT);
  if (!sendCommand(startCmd, "CONNECT", 15000)) {
    Serial.println("TCP CONNECT FAILED");
    return;
  }

  delay(800);

  // Send size
  String sendCmd = "AT+CIPSEND=" + String(http.length());
  if (!sendCommand(sendCmd, ">", 10000)) {
    Serial.println("CIPSEND FAILED");
    return;
  }

  delay(300);

  // Send HTTP
  espSerial.print(http);
  Serial.println("HTTP SENT TO ESP01");
}
