# WA OTP Bot

Telegram থেকে WhatsApp নাম্বার রেজিস্টার + সেশন রাখার বট (whalibmob ভিত্তিক)।

## Railway deploy

1. GitHub-এ রিপো পাবলিক/প্রাইভেট বানিয়ে সব ফাইল পুশ কর।
2. Railway → New Project → Deploy from GitHub repo → রিপো সিলেক্ট।
3. **Volume যোগ কর** → Mount path: `/data` (এটা ছাড়া রিস্টার্টে সব সেশন মুছে যাবে)।
4. Variables:
   - `BOT_TOKEN` — @BotFather থেকে
   - `OWNER_ID` — নিজের Telegram numeric id
   - `WA_NAME` — ডিফল্ট ডিসপ্লে নেম (অপশনাল)
5. Deploy। লগে `বট চালু` দেখলে DM-এ `/start`।

## কমান্ড

| কমান্ড | কাজ |
|---|---|
| `/try +8801…` | OTP রিকোয়েস্ট, SMS/Voice বাটন আসবে |
| `/give +8801…` | নতুন নাম্বার দিয়ে লগইন |
| `/list` | কত নাম্বার লগইন আছে |
| `/check +8801…` | স্টেটাস |
| `/logout +8801…` | লগআউট + সেশন আর্কাইভ |
| `/stats` | সারসংক্ষেপ |

## নোট

- OTP যাওয়ার চেষ্টা sms → voice → wa_old, আর silent push অটো ধরা হয়।
- নাম্বার ban খেলে বট নিজেই লগআউট করে সেশন `sessions/_banned/`-এ সরায় আর তোমাকে জানায়।
- সব unofficial — WhatsApp যেকোনো সময় নাম্বার ব্লক করতে পারে। ভার্চুয়াল নাম্বারে ব্লক বেশি হয়।
- একই নাম্বার আসল ফোনে চালু থাকলে সেখানকার WhatsApp লগআউট হয়ে যাবে।