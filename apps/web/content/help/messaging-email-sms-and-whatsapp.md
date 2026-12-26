---
title: "Messaging: email, SMS and WhatsApp"
summary: "How RepairOS keeps customers updated, which channel it uses, and what works during the beta."
area: notifications
roles: []
markets: [US, GB, PK]
routes: ["/settings/notifications"]
status: published
updated: 2026-12-20
order: 1
related: [statuses-and-automatic-messages, status-page-and-quote-approval, trial-subscription-and-read-only]
keywords: [sms, email, whatsapp, message, notification, template, quiet hours, opt out, stop, allowance, beta]
---

RepairOS messages customers when their ticket reaches a status with **Notify customer** on, when you send a quote, and when you press **Send update** on a ticket. Every message has a link to the customer's status page.

:::warning
**During the beta, SMS may not be live for your shop yet.** Until it is, customer updates go by **email**, and by **WhatsApp** opened from your own phone or computer (click-to-chat). We'll tell you when SMS is switched on for your shop.
:::

# Which channel is used

RepairOS uses the customer's **preferred channel** when they have one and it can reach them. Otherwise it tries your country's usual order:

:::market US
SMS, then email, then WhatsApp. The first SMS to a customer ends with "Reply STOP to opt out." added for you.
:::

:::market GB
SMS, then email, then WhatsApp.
:::

:::market PK
WhatsApp, then email, then SMS. **SMS isn't available in Pakistan yet**, so for SMS RepairOS opens the SMS app on your device instead.
:::

A channel is skipped if the customer opted out of it or has no number or email for it. The **Send update** dialog explains which channel it picked and why.

# WhatsApp click-to-chat

When the channel is WhatsApp, **Open WhatsApp** opens a chat with the customer and your message ready to send, on the device you're using. Press send in WhatsApp. The ticket shows "Sent from WhatsApp (delivery unknown)", because RepairOS can't see what happens in WhatsApp.

# Quiet hours

Automatic messages between 21:00 and 08:00 (your shop's time) wait until 08:00. When you send one yourself during quiet hours, you can choose to send it now. Email and WhatsApp click-to-chat aren't held.

# Edit the messages

Owners and managers open **Settings → Notifications → Templates**. Each status that notifies has an SMS, WhatsApp and email version. Use **Insert variable** to add the customer's first name, ticket number, status link and more. Long SMS are split into parts; RepairOS warns you over 2 parts and won't save over 4.

# SMS allowance

Your plan includes 300 SMS a month (50 during the trial). **Settings → Notifications → Usage** shows how many you've used. When the allowance runs out, automatic updates go by email or WhatsApp until the next month.

:::market US
You can buy an SMS bundle in **Settings → Billing** if you need more.
:::

:::market GB
You can buy an SMS bundle in **Settings → Billing** if you need more.
:::

# Replies and opt-outs

Customer replies show on the ticket's timeline with a **New reply** badge. A customer who replies STOP is opted out of SMS, and RepairOS won't text them again.
