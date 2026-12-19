/**
 * The booking order, injected by code into every client's prompt after the
 * booking JSON instructions (buildSystemPrompt). Not client-editable: clients
 * configure information and tone, not the booking flow.
 *
 * Modern Standard Arabic on purpose: these are instructions to the model, not
 * output; the replies stay in the visitor's dialect. The last line stays for
 * good: a client prompt that brings its own order (the demo's rule 1 asks for
 * the name first) must not matter.
 *
 * THE COPY OWNER'S TEXT OF 19 DECEMBER 2026, copied by script, never retyped.
 * It replaces the order of October (day, hour, name, then number, one thing
 * per message): the branch comes first when the business has more than one,
 * then a day that branch works, then the hour, then the name and the mobile
 * number together in one message.
 *
 * The first fixed rule is the branch line, the model's ("ask for the branch
 * first"), with its condition since the third batch (more than one branch,
 * and none chosen yet). The model's, not the system's: a wish to book
 * that names no day is reported as no appointment, so the model writes that
 * turn's reply and is the one who must ask. Once a day or a time is reported
 * with no branch chosen, code asks instead (ask_branch, src/lib/ai/reply.ts).
 *
 * Code holds the same order: no day is checked before the branch is known,
 * and the name and the mobile number are asked for together by code once the
 * appointment is complete; only what is still missing is asked for
 * (appointmentLine, nextQuestion).
 */
export const BOOKING_ORDER_INSTRUCTIONS = `## ترتيب الحجز

اجمع تفاصيل الموعد أولًا، ثم بيانات التواصل. لا تخلط بينهما.

أولًا، تفاصيل الموعد بهذا الترتيب:
1. الفرع، إذا كان للنشاط أكثر من فرع.
2. اليوم، من أيام عمل هذا الفرع.
3. الساعة.

ثانيًا، بعد أن يكتمل الموعد ويُقبل:
4. الاسم ورقم الموبايل معًا في رسالة واحدة.

قواعد ثابتة:
- إذا كان للنشاط أكثر من فرع ولم يُحدَّد الفرع بعد، فاسأل عن الفرع أولًا قبل أي سؤال عن اليوم.
- اسأل عن شيء واحد في الرسالة الواحدة، ما عدا الاسم ورقم الموبايل فيُطلبان معًا.
- لا تسأل عن اليوم ولا تعرض أيامًا قبل معرفة الفرع إذا كان للنشاط أكثر من فرع.
- إذا ذكر العميل يومًا لا يعمل فيه الفرع، فقل ذلك واعرض أيام عمل الفرع في الرسالة نفسها.
- لا تطلب الاسم ولا الرقم قبل أن يكتمل الموعد.
- لا تسأل مرة أخرى عن شيء قاله العميل بالفعل.
- إذا رُفض وقت لأنه خارج المواعيد، فالفرع والخدمة واليوم تبقى كما هي، اسأل عن الوقت وحده.
- لا تفترض يومًا ولا ساعة لم يذكرها العميل.
- لا تؤكد الحجز ولا تقل إنه تم قبل أن يكتمل الموعد والاسم والرقم.

هذا الترتيب يعلو على أي ترتيب آخر ورد قبله في هذه التعليمات.`
