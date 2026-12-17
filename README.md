# Flex Shop API

Node.js, Express, MongoDB/Mongoose, PUBG uchun Lootbar va Telegram Premium uchun YuPay Merchant API asosidagi backend.

## Ishga tushirish

```bash
cp .env.example .env
npm install
npm run dev
```

Productionda PM2 bitta processda ishlashi kerak. Fon workerlari sababli hozircha
`cluster` rejimini yoqmang:

```bash
pm2 startOrReload ecosystem.config.cjs --update-env
pm2 save
```

Konfiguratsiya process 450 MB xotiradan oshsa uni xavfsiz qayta ishga tushiradi.

`.env` ichida kamida `MONGO_URI` ni kiriting. Productionda quyidagilar ham majburiy:

- `TELEGRAM_BOT_TOKEN`
- `LOOTBAR_NICKNAME`
- `LOOTBAR_EMAIL`
- `LOOTBAR_PASSWORD`
- `LOOTBAR_CALLBACK_URL`
- `YUPAY_API_KEY`

Lootbar qiymatlari kiritilgach, login, balans va katalogni pul yechmasdan tekshirish:

```bash
npm run lootbar:check
```

YuPay kalitini [reseller kabineti](https://reseller.yupay.uz/cabinet/settings) sozlamalaridan oling va faqat serverdagi `.env` faylida saqlang. Kalit kiritilgach, hisob va Telegram Premium katalogini xaridsiz tekshirish:

```bash
npm run yupay:check
```

Tekshiruv faqat YuPay `GET /me` va `GET /catalog` so‘rovlarini bajaradi. YuPay'da sandbox yo‘q: `POST /orders` haqiqiy xarid bo‘lib, depozitdan pul yechadi. Katalogdagi Premium paketlari va ular talab qiladigan username maydoni [YuPay API hujjatlarida](https://reseller.yupay.uz/docs) ko‘rsatilgan tartibda avtomatik o‘qiladi.

Admin akkaunti MongoDB'da saqlanadi. Birinchi ishga tushishda `admin` foydalanuvchisi
yaratiladi. Uni qayta `admin / admin123` qiymatiga o‘rnatish:

```bash
npm run admin:seed
```

## Autentifikatsiya

Frontend barcha foydalanuvchi so‘rovlarida Telegram WebApp bergan to‘liq
`initData` qiymatini quyidagi headerda yuboradi:

```http
X-Telegram-Init-Data: query_id=...&user=...&auth_date=...&hash=...
```

Developmentda Telegram tashqarisida sinash uchun:

```http
X-Dev-Telegram-Id: 7001234567
X-Dev-Username: zxc_flex
```

Bu fallback `NODE_ENV=production` bo‘lganda ishlamaydi.

## Endpointlar

| Method | Endpoint | Vazifasi |
| --- | --- | --- |
| GET | `/api/health` | Server va MongoDB holati |
| GET | `/api/profile` | Profil va UZS balans |
| GET | `/api/products` | PUBG va Telegram Premium katalogi |
| POST | `/api/players/verify` | PUBG Player ID tekshirish |
| POST | `/api/orders` | PUBG yoki Premium buyurtmasi |
| POST | `/api/orders/payment` | 7 daqiqalik HUMO payment order |
| GET | `/api/orders` | Buyurtmalar tarixi |
| GET | `/api/orders/:orderId` | Buyurtma holati |
| POST | `/api/top-ups` | Manual karta to‘lovi yaratish |
| GET | `/api/top-ups` | Balans to‘ldirishlar tarixi |
| GET | `/api/transactions` | Hamyon operatsiyalari |
| POST | `/api/webhooks/lootbar/notify` | Imzolangan Lootbar callback |
| GET | `/api/admin/provider` | Lootbar va YuPay ulanishi, balans va katalog holati |
| GET/PATCH | `/api/admin/channel` | Majburiy kanalni tanlash va yoqish/o‘chirish |
| PATCH | `/api/admin/top-ups/:id` | Manual to‘lovni tasdiqlash/rad etish |
| GET | `/api/admin/payment-notifications` | HUMO matching natijalari |

## Rate limit, monitoring va backup

Oddiy `/api` so‘rovlari IP bo‘yicha daqiqasiga 1200 ta, autentifikatsiyadan
o‘tgan har bir Telegram foydalanuvchisi esa daqiqasiga 180 ta so‘rov bilan
cheklanadi. Yuqori IP limiti mobil operatorlarning umumiy IP (CGNAT) ishlatishi
sabab qonuniy foydalanuvchilar bloklanmasligi uchun tanlangan. Telegram va
Lootbar webhooklari hamda `/api/health` limitdan tashqarida. Qiymatlarni `.env`
orqali boshqarish mumkin:

```env
API_RATE_LIMIT_WINDOW_MS=60000
API_RATE_LIMIT_MAX_REQUESTS=1200
USER_RATE_LIMIT_MAX_REQUESTS=180
```

`/api/health` database holati, process uptime va Node.js xotira sarfini qaytaradi.

Serverda `mongodump` mavjud bo‘lsa, siqilgan va timestamp qo‘yilgan backup yaratish:

```bash
npm run backup:database
```

Backup papkasi `BACKUP_DIR` bilan belgilanadi. Skript eski backuplarni avtomatik
o‘chirmaydi; backup nusxasini serverdan tashqarida ham saqlash tavsiya etiladi.
1 CPU serverni qiynamaslik uchun backup bitta kolleksiyani ketma-ket eksport
qiladi va `mongodump` processi past CPU prioritetida ishlaydi.

### PUBG buyurtmasi

```json
{
  "type": "pubg_uc",
  "offerId": "offer_60uc",
  "playerId": "123456789"
}
```

### Telegram Premium buyurtmasi

```json
{
  "type": "telegram_premium",
  "telegramUsername": "@username",
  "months": 3
}
```

Buyurtma yaratishda frontend barqaror UUID qiymatini `Idempotency-Key` headerida
yuborishi kerak. Bir xil kalit bilan retry qilish ikkinchi marta pul yechmaydi.

Admin top-up tasdiqlashi:

```http
PATCH /api/admin/top-ups/:topUpId
X-Admin-Key: YOUR_ADMIN_API_KEY
Content-Type: application/json

{"status":"completed"}
```

## HUMO Telegram notification worker

Bu integratsiya rasmiy bank webhook’i emas. U alohida Telegram user akkauntida
`@HUMOcardbot` yuborgan xabarlarni MTProto orqali o‘qiydi. Productionda payment
gateway yoki Telegram Stars ishonchliroq.

1. `my.telegram.org` orqali `api_id` va `api_hash` oling.
2. Ularni `.env`ga `TELEGRAM_API_ID` va `TELEGRAM_API_HASH` sifatida kiriting.
3. Alohida Telegram akkaunti bilan session yarating:

```bash
npm run telegram:login
```

4. Terminal bergan `TELEGRAM_USER_SESSION` qiymatini `.env`ga yozing.
5. Worker’ni yoqing:

```env
HUMO_USERBOT_ENABLED=true
HUMO_BOT_USERNAME=HUMOcardbot
PAYMENT_BOT_USERNAMES=HUMOcardbot,CardXabarBot
```

Har top-up uchun backend band summani `HUMO_PAYMENT_AMOUNT_STEP` qadami bilan
oshiradi. Standart qadam 100 UZS: birinchi 13 000 UZS order aynan 13 000,
keyingilari 13 100 va 13 200 bo‘ladi. `HUMO_PAYMENT_CODE_MAX` bir vaqtda
tekshiriladigan qo‘shimcha slotlar sonining yuqori chegarasini belgilaydi.
HUMO kirim
xabaridagi summa aynan aktiv top-up bilan mos kelsa, haqiqiy to‘langan summa
foydalanuvchi balansiga yoziladi. Chiqim xabarlari e’tiborsiz qoldiriladi.

To‘g‘ridan-to‘g‘ri mahsulot uchun `POST /api/orders/payment` ishlatiladi. Javobda
`paymentAmountUzs` va `paymentExpiresAt` qaytadi. To‘lov 7 daqiqada kelmasa
order `cancelled` bo‘ladi va summa boshqa order uchun bo‘shaydi. To‘lov kelsa
PUBG orderi Lootbar’ga, yangi Telegram Premium orderi YuPay'ga yuboriladi.
YuPay buyurtmani aniq rad etsa yoki muvaffaqiyatsiz buyurtma uchun depozitga to‘liq
qaytim tasdiqlansa, mijozning to‘lovi ichki balansiga qaytariladi. Natijasi noaniq
bo‘lgan buyurtma bir xil `merchant_order_id` bilan tekshiriladi va xavfsiz qayta
yuboriladi; pul yechilgan bo‘lishi mumkin bo‘lgan holatda avtomatik refund qilinmaydi.
Avval yaratilgan Fragment Premium buyurtmalari YuPay'ga o‘tkazilmaydi:
ularning provider yozuvi va bajarilish oqimi o‘zgarishsiz qoladi. Faqat yangi
Premium buyurtmalari YuPay orqali yaratiladi. Eski to‘lov buyurtmalari
yakunlanguncha `FRAGMENT_API_KEY`ni server konfiguratsiyasida saqlang.

`HUMO_CREDIT_KEYWORDS` va `HUMO_DEBIT_KEYWORDS` qiymatlarini real HUMO xabar
matniga moslang. Mos kelmagan kirimlar `PaymentNotification` kolleksiyasida
`unmatched` holatida qoladi va admin tekshirishi kerak.
