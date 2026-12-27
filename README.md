# Dream Team 2027 — سيرفر الأونلاين (بروتوتايب)

سيرفر Node صغير بيشغّل **لوبي + غرف + ماتش ١١ ضد ١١** عبر WebSocket، ومكتوب عشان يشتغل مجاناً على Render
(من غير كارت بنكي) وتقدر تحدّثه كل يوم من الموبايل.

- اللينك المباشر: https://dream-team-server.onrender.com
- حالة السيرفر لحظياً (JSON): https://dream-team-server.onrender.com/stats
- فحص سريع: https://dream-team-server.onrender.com/healthz

## الملفات

| ملف | وظيفته |
| --- | --- |
| `server.js` | السيرفر: اللوبي، الغرف، الماتش ميكينج (طابور)، محاكاة الماتش، وبث الحالة للاعبين |
| `index.html` | صفحة تجربة في المتصفح (عربي، RTL) بتوريك الغرف والملعب والبنج وحالة السيرفر |
| `loadtest.js` | سكربت اختبار تحميل: بيفتح N اتصال WebSocket حقيقي ويقيس زمن الاستجابة |
| `mmtest.js` | اختبار الماتش ميكينج: اتصالين حقيقيين يدخلوا الطابور ويتجمعوا أوتوماتيك |
| `package.json` | اعتماديات المشروع (`ws` بس) وأوامر التشغيل |

## إزاي تعدّل من الموبايل

1. افتح الريبو على GitHub من المتصفح.
2. اضغط على الملف → علامة القلم (Edit) → عدّل → Commit changes.
3. Render بيعمل Deploy تلقائي في خلال دقيقة–دقيقتين، والصفحة بتتحدث لوحدها.

متغيرات بيئة اختيارية (Render → Environment):

| المتغير | الافتراضي | معناه |
| --- | --- | --- |
| `TICK_HZ` | `10` | عدد مرات تحديث الماتش في الثانية |
| `QUEUE_BOT_SECONDS` | `15` | لو مفيش لاعب تاني بعد الثواني دي في الطابور، اللاعب يتجمع مع بوت (`0` = البوت مقفول) |
| `QUEUE_MAX` | `500` | أقصى عدد في الطابور |
| `ROOM_CAPACITY` | `60` | أقصى عدد لاعبين في الغرفة |
| `MATCH_SECONDS` | `180` | طول الماتش بالثواني (للبروتوتايب) |

## بروتوكول الرسايل (JSON)

### الماتش ميكينج (الأساسي في اللعبة)

اللاعب يدوس «العب أونلاين» → يبعت `queue` → يستنى → السيرفر يجيبه مع أول لاعب تاني في الطابور أوتوماتيك،
ويبعتله `matched` وبعدها `kickoff` على طول. مفيش غرف ولا أكواد على اللعبة.

```json
{"t":"queue","name":"Adam","squad":[{"n":"Salah","p":"FW","r":90}]}
{"t":"queue","cancel":true}
```

من السيرفر:

```json
{"t":"queue","status":"waiting","pos":1,"waited":3,"players":1,"botIn":15}
{"t":"queue","status":"cancelled"}
{"t":"matched","you":12,"room":{"id":"9319","players":[...]},
 "opponent":{"id":13,"name":"سامح","team":"a","isBot":false,"squad":[...]},
 "seconds":120,"left":120,"startedAt":1766000000000,"vsBot":false,"waitedSec":4}
{"t":"kickoff","room":{...},"seconds":120,"left":120,"startedAt":1766000000000}
```

- `queue` بتتبعت كل ثانية أثناء الانتظار (`waited` = ثواني الانتظار، `botIn` = بعد كام ثانية يجيلك بوت).
- `matched` بعدها `kickoff` فوراً — الماتش بيبدأ من غير `start`.
- الخصم ممكن يكون بوت (`isBot:true`, `vsBot:true`) لو مفيش حد تاني بعد `QUEUE_BOT_SECONDS`.
- الرسايل دي كلها محتاجة كود الدخول (`auth`) لو `ACCESS_CODE` متظبط.

### الغرف بالأكواد (لسه موجودة للاختبار)

```json
{"t":"hello","name":"Adam"}
{"t":"create","name":"Adam","roomName":"ماتش"}
{"t":"join","room":"9319","name":"Adam"}
{"t":"ready","v":true}
{"t":"start"}
{"t":"input","x":0.5,"y":-1}
{"t":"ping","id":"p1"}
{"t":"chat","m":"يلا"}
```

من السيرفر للعميل:

```json
{"t":"welcome","id":12,"rooms":[...],"tickHz":10}
{"t":"lobby","rooms":[{"id":"9319","state":"lobby","count":3,"cap":60}]}
{"t":"room","room":{"id":"9319","players":[...],"score":{"h":0,"a":0}}}
{"t":"kickoff","seconds":180}
{"t":"snap","k":152,"b":[3.4,-8.1],"s":[1,0],"p":[[12,3.4,-8.1]],"left":143}
{"t":"pong","id":"p1"}
```

`snap` هو أهم رسالة: بتوصل ١٠ مرات في الثانية وبتشيل مكان الكورة، السكور، ومواقع اللاعبين.

## ربط اللعبة (Godot 4 / أندرويد)

```gdscript
var ws := WebSocketPeer.new()
ws.connect_to_url("wss://dream-team-server.onrender.com")

func _process(_d):
    ws.poll()
    while ws.get_available_packet_count() > 0:
        var msg = JSON.parse_string(ws.get_packet().get_string_from_utf8())
        if msg.t == "snap":
            pass # حرّك اللاعبين والكورة من msg.p و msg.b

func send_input(x, y):
    ws.send_text(JSON.stringify({"t":"input","x":x,"y":y}))
```

## اختبار التحميل

```bash
node loadtest.js wss://dream-team-server.onrender.com 50 30 10
# 50 = عدد الاتصالات، 30 = ثواني، 10 = رسايل/ثانية لكل لاعب
```

## حدود الخطة المجانية (Render Free)

- ٥١٢ ميجا رام و٠.١ CPU.
- بينام بعد ١٥ دقيقة من غير أي رسايل (الصحوة بتاخد حوالي دقيقة).
- ٧٥٠ ساعة تشغيل في الشهر.
- ٥ جيجا باندويدث خارج في الشهر — يعني حوالي ٣ ساعات لعب كامل بـ٥٠ لاعب.

## أفكار للنقل لسيرفر أقوى لاحقاً

- تقليل معدل الرسايل: `TICK_HZ=5` وتحديث ٢٠ مرة/ثانية للاعب اللي جوه الكورة بس.
- تحويل `snap` لصيغة ثنائية (ArrayBuffer) بدل JSON — بيقلل الباندويدث حوالي ١٠ مرات.
- تقسيم اللاعبين على أكتر من غرفة (٢٢ لاعب للماتش) عشان السيرفر الواحد يشيل ماتشات كتير.
