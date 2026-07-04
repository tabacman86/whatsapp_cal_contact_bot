const SCRIPT_PROPERTIES = PropertiesService.getScriptProperties();

const CONFIG = {
  timeZone: SCRIPT_PROPERTIES.getProperty('TIME_ZONE') || 'Asia/Jerusalem',
  openAiModel: SCRIPT_PROPERTIES.getProperty('OPENAI_MODEL') || 'gpt-4o-mini',
  logSheetName: 'Bot Logs',
  defaultEventMinutes: 60,
  pendingEventTtlSeconds: 10 * 60,
  contactWizardTtlSeconds: 30 * 60,
  processedMessageTtlSeconds: 6 * 60 * 60,
  duplicateWindowMinutes: 5,
  maxImageBytes: 10 * 1024 * 1024
};

const REQUIRED_PROPERTIES = [
  'OPENAI_API_KEY',
  'CALENDAR_ID',
  'TWILIO_ACCOUNT_SID',
  'TWILIO_AUTH_TOKEN',
  'TWILIO_WHATSAPP_NUM',
  'ALLOWED_NUMBERS'
];

const EVENT_SCHEMA = {
  name: 'calendar_event_intent',
  strict: true,
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['intent', 'confidence', 'missingFields', 'event'],
    properties: {
      intent: {
        type: 'string',
        enum: ['create_event', 'not_an_event']
      },
      confidence: {
        type: 'number',
        minimum: 0,
        maximum: 1
      },
      missingFields: {
        type: 'array',
        items: {
          type: 'string',
          enum: ['title', 'date', 'startTime']
        }
      },
      event: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'description', 'date', 'startTime', 'endTime', 'location'],
        properties: {
          title: { type: 'string' },
          description: { type: 'string' },
          date: { type: 'string' },
          startTime: { type: 'string' },
          endTime: { type: 'string' },
          location: { type: 'string' }
        }
      }
    }
  }
};

const CONTACT_SCHEMA = {
  name: 'contact',
  strict: true,
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['firstName', 'lastName', 'company', 'phoneNumber', 'email', 'label'],
    properties: {
      firstName: { type: 'string' },
      lastName: { type: 'string' },
      company: { type: 'string' },
      phoneNumber: { type: 'string' },
      email: { type: 'string' },
      label: { type: 'string' }
    }
  }
};

function doPost(e) {
  const params = e && e.parameter ? e.parameter : {};
  const from = String(params.From || '').trim();
  const messageSid = String(params.MessageSid || '').trim();

  try {
    validateConfiguration();
    logEvent('webhook_received', {
      messageSid: messageSid,
      sender: hashForLog(from),
      hasBody: Boolean(params.Body),
      mediaCount: parseInt(params.NumMedia || '0', 10)
    });

    if (!isAllowedSender(from)) {
      logEvent('unauthorized_sender', { sender: hashForLog(from), messageSid: messageSid });
      return webhookResponse();
    }

    if (messageSid && !claimMessage(messageSid)) {
      logEvent('duplicate_webhook', { messageSid: messageSid });
      return webhookResponse();
    }

    const reply = routeIncomingMessage(params, from);
    if (reply) {
      sendWhatsAppReply(from, reply);
    }

    logEvent('message_processed', {
      messageSid: messageSid,
      sender: hashForLog(from)
    });
  } catch (error) {
    logError('webhook_failed', error, { messageSid: messageSid, sender: hashForLog(from) });
    if (from && safeIsAllowedSender(from)) {
      try {
        sendWhatsAppReply(from, '⚠️ אירעה שגיאה זמנית. אפשר לנסות שוב בעוד כמה דקות.');
      } catch (replyError) {
        logError('error_reply_failed', replyError);
      }
    }
  }

  return webhookResponse();
}

function routeIncomingMessage(params, from) {
  const body = String(params.Body || '').trim();
  const command = body.toLowerCase();

  if (isContactWizardStart(command)) {
    return startContactWizard(from);
  }

  const contactWizard = getContactWizard(from);
  const pendingEvent = getPendingEvent(from);

  if (isCancelCommand(command)) {
    return cancelActiveOperation(from, Boolean(contactWizard), Boolean(pendingEvent));
  }

  if (contactWizard) {
    return handleContactWizardInput(body, from, contactWizard);
  }

  if (pendingEvent) {
    if (isConfirmationCommand(command)) {
      return confirmPendingEvent(from);
    }
    const pendingEventEdit = getPendingEventEdit(from);
    if (pendingEventEdit) {
      return handlePendingEventEditValue(body, from, pendingEvent, pendingEventEdit);
    }
    const editStart = parseEventEditStartCommand(body);
    if (editStart) {
      return startPendingEventEdit(from, editStart);
    }
    if (isEventEditCommand(body)) {
      return editPendingEvent(body, from, pendingEvent);
    }
    if (command === 'help' || command === 'עזרה') {
      return `${formatEventConfirmation(pendingEvent)}\n\n${eventEditHelpMessage()}`;
    }
    return pendingEventActiveMessage(pendingEvent);
  }

  if (command === 'help' || command === 'עזרה') {
    return helpMessage();
  }

  if (command.startsWith('add contact:') || command.startsWith('הוסף איש קשר:')) {
    return handleContactRequest(
      body.replace(/^add contact:/i, '').replace(/^הוסף איש קשר:/, '').trim()
    );
  }

  const numMedia = parseInt(params.NumMedia || '0', 10);
  const mediaType = String(params.MediaContentType0 || '');
  const mediaUrl = String(params.MediaUrl0 || '');

  if (numMedia > 0 && mediaType.startsWith('image/') && mediaUrl) {
    return handleImageMessage(mediaUrl, mediaType, body, from);
  }

  if (body) {
    return handleTextEventRequest(body, from);
  }

  return helpMessage();
}

function handleTextEventRequest(body, from) {
  const extracted = extractEventData(body, null, null);
  return preparePendingEvent(extracted, from);
}

function handleImageMessage(mediaUrl, mediaType, caption, from) {
  try {
    const response = fetchTwilioMedia(mediaUrl);
    const responseCode = response.getResponseCode();

    if (responseCode < 200 || responseCode >= 300) {
      logEvent('media_download_failed', { responseCode: responseCode });
      return '⚠️ לא הצלחתי להוריד את התמונה.';
    }

    const blob = response.getBlob();
    const bytes = blob.getBytes();
    if (bytes.length > CONFIG.maxImageBytes) {
      return '⚠️ התמונה גדולה מדי. אפשר לשלוח תמונה קטנה מ־10MB.';
    }

    const base64Image = Utilities.base64Encode(bytes);
    const extracted = extractEventData(
      caption || 'חלץ את האירוע מההזמנה שבתמונה.',
      base64Image,
      mediaType
    );
    return preparePendingEvent(extracted, from);
  } catch (error) {
    logError('image_processing_failed', error);
    return '⚠️ לא הצלחתי להבין את התמונה. אפשר לנסות שוב או לשלוח את הפרטים בטקסט.';
  }
}

function preparePendingEvent(extraction, from) {
  if (!extraction || extraction.intent !== 'create_event' || extraction.confidence < 0.65) {
    return '⛔ לא זיהיתי אירוע ברור. לדוגמה: "פגישה עם דנה ביום חמישי ב־15:30".';
  }

  if (extraction.missingFields.length > 0) {
    return missingFieldsMessage(extraction.missingFields);
  }

  let eventData;
  try {
    eventData = normalizeAndValidateEvent(extraction.event);
  } catch (error) {
    logError('event_validation_failed', error);
    return '⛔ פרטי האירוע אינם תקינים או חסרים. נא לציין תאריך ושעת התחלה ברורים.';
  }

  storePendingEvent(from, eventData);
  return formatEventConfirmation(eventData);
}

function confirmPendingEvent(from) {
  const pending = getPendingEvent(from);
  if (!pending) {
    return 'אין אירוע שממתין לאישור. אפשר לשלוח אירוע חדש.';
  }

  try {
    const existing = findDuplicateEvent(pending);
    if (existing) {
      deletePendingEvent(from);
      return `ℹ️ האירוע "${pending.title}" כבר קיים ביומן. לא נוצר עותק נוסף.`;
    }

    createCalendarEvent(pending);
    deletePendingEvent(from);
    return `✅ האירוע "${pending.title}" נוסף ליומן בהצלחה.`;
  } catch (error) {
    logError('calendar_create_failed', error);
    return '⚠️ לא הצלחתי להוסיף את האירוע ליומן. האירוע עדיין ממתין לאישור, ואפשר לנסות שוב.';
  }
}

function cancelPendingEvent(from) {
  if (!getPendingEvent(from)) {
    return 'אין אירוע שממתין לביטול.';
  }

  deletePendingEvent(from);
  return '🗑️ האירוע בוטל ולא נוסף ליומן.';
}

function cancelActiveOperation(from, hasContactWizard, hasPendingEvent) {
  if (!hasContactWizard && !hasPendingEvent) {
    return 'אין פעולה פעילה לביטול.';
  }

  if (hasContactWizard) {
    deleteContactWizard(from);
  }
  if (hasPendingEvent) {
    deletePendingEvent(from);
  }

  logEvent('active_operation_cancelled', {
    sender: hashForLog(from),
    contactWizard: hasContactWizard,
    pendingEvent: hasPendingEvent
  });

  if (hasContactWizard && hasPendingEvent) {
    return '🗑️ יצירת איש הקשר והאירוע שממתין לאישור בוטלו.';
  }
  if (hasContactWizard) {
    return '🗑️ יצירת איש הקשר בוטלה.';
  }
  return '🗑️ האירוע בוטל ולא נוסף ליומן.';
}

function editPendingEvent(message, from, pending) {
  try {
    const edit = parseEventEditCommand(message);
    if (!edit) {
      return eventEditHelpMessage();
    }

    const local = eventToLocalParts(pending);
    if (edit.type === 'subject') {
      local.title = edit.value;
    } else if (edit.type === 'date') {
      local.date = edit.value;
    } else if (edit.type === 'time') {
      local.startTime = edit.startTime;
      local.endTime = edit.endTime;
    }

    const updated = normalizeAndValidateEvent({
      title: local.title,
      description: pending.description || '',
      location: pending.location || '',
      date: local.date,
      startTime: local.startTime,
      endTime: local.endTime
    });
    storePendingEvent(from, updated);
    deletePendingEventEdit(from);
    logEvent('pending_event_edited', {
      sender: hashForLog(from),
      field: edit.type
    });
    return `✏️ האירוע עודכן.\n\n${formatEventConfirmation(updated)}`;
  } catch (error) {
    logError('pending_event_edit_failed', error, {
      sender: hashForLog(from)
    });
    return `⚠️ השינוי אינו תקין והאירוע המקורי נשמר.\n\n${eventEditHelpMessage()}`;
  }
}

function startPendingEventEdit(from, editStart) {
  storePendingEventEdit(from, editStart);
  return pendingEventEditPrompt(editStart.type);
}

function handlePendingEventEditValue(message, from, pending, editState) {
  const value = String(message || '').trim();
  const command = value.toLowerCase();
  if (command === 'help' || command === 'עזרה') {
    return pendingEventEditPrompt(editState.type);
  }

  const edit = parsePendingEventEditValue(editState.type, value);
  if (!edit) {
    return `⚠️ הערך לא תקין.\n\n${pendingEventEditPrompt(editState.type)}`;
  }

  return editPendingEvent(formatEditCommand(edit), from, pending);
}

function parsePendingEventEditValue(type, value) {
  if (type === 'subject') {
    const title = sanitizeText(value, 160);
    return title ? { type: 'subject', value: title } : null;
  }
  if (type === 'date') {
    const match = value.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/);
    if (!match) return null;
    const day = String(parseInt(match[1], 10)).padStart(2, '0');
    const month = String(parseInt(match[2], 10)).padStart(2, '0');
    const date = `${match[3]}-${month}-${day}`;
    return isValidDatePart(date) ? { type: 'date', value: date } : null;
  }
  if (type === 'time') {
    const match = value.match(/^(?:(?:from|frim|מ(?:שעה)?)\s*)?(\d{1,2}(?::\d{2})?)\s*(?:to|עד|[-–])\s*(\d{1,2}(?::\d{2})?)$/i);
    if (!match) return null;
    const startTime = normalizeClockTime(match[1]);
    const endTime = normalizeClockTime(match[2]);
    if (!startTime || !endTime) return null;
    return { type: 'time', startTime: startTime, endTime: endTime };
  }
  return null;
}

function formatEditCommand(edit) {
  if (edit.type === 'subject') {
    return `subject: ${edit.value}`;
  }
  if (edit.type === 'date') {
    const parts = edit.value.split('-');
    return `date: ${parts[2]}/${parts[1]}/${parts[0]}`;
  }
  return `time: from ${edit.startTime} to ${edit.endTime}`;
}

function pendingEventEditPrompt(type) {
  if (type === 'subject') {
    return 'מה הנושא החדש? לדוגמה: פגישה עם אור והלני';
  }
  if (type === 'date') {
    return 'מה התאריך החדש? לדוגמה: 25/06/2026';
  }
  return 'מה השעה החדשה? לדוגמה: מ 14:00 עד 15:30';
}

function parseEventEditStartCommand(message) {
  const text = String(message || '').trim();
  if (/^(?:change\s+subject|new\s+subject|שינוי\s+נושא|שנה\s+נושא|נושא\s+חדש)$/i.test(text)) {
    return { type: 'subject' };
  }
  if (/^(?:change\s+date|new\s+date|שינוי\s+תאריך|שנה\s+תאריך|תאריך\s+חדש)$/i.test(text)) {
    return { type: 'date' };
  }
  if (/^(?:change\s+time|new\s+time|שינוי\s+שעה|שינוי\s+זמן|שנה\s+שעה|שעה\s+חדשה|זמן\s+חדש)$/i.test(text)) {
    return { type: 'time' };
  }
  return null;
}

function parseEventEditCommand(message) {
  const text = String(message || '').trim();
  let match = text.match(/^(?:subject|title|change\s+subject|new\s+subject|נושא|כותרת|נושא\s+חדש|שינוי\s+נושא|שנה\s+נושא)\s*:\s*(.+)$/i);
  if (match) {
    const title = sanitizeText(match[1], 160);
    return title ? { type: 'subject', value: title } : null;
  }

  match = text.match(/^(?:date|change\s+date|new\s+date|תאריך|תאריך\s+חדש|שינוי\s+תאריך|שנה\s+תאריך)\s*:\s*(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/i);
  if (match) {
    const day = String(parseInt(match[1], 10)).padStart(2, '0');
    const month = String(parseInt(match[2], 10)).padStart(2, '0');
    const date = `${match[3]}-${month}-${day}`;
    return isValidDatePart(date) ? { type: 'date', value: date } : null;
  }

  match = text.match(
    /^(?:time|change\s+time|new\s+time|שעה|זמן|שעה\s+חדשה|זמן\s+חדש|שינוי\s+שעה|שינוי\s+זמן|שנה\s+שעה)\s*:\s*(?:(?:from|frim|מ(?:שעה)?)\s*)?(\d{1,2}(?::\d{2})?)\s*(?:to|עד|[-–])\s*(\d{1,2}(?::\d{2})?)$/i
  );
  if (match) {
    const startTime = normalizeClockTime(match[1]);
    const endTime = normalizeClockTime(match[2]);
    if (!startTime || !endTime) return null;
    return { type: 'time', startTime: startTime, endTime: endTime };
  }

  return null;
}

function normalizeClockTime(value) {
  const parts = String(value || '').split(':');
  const hour = parseInt(parts[0], 10);
  const minute = parts.length > 1 ? parseInt(parts[1], 10) : 0;
  const normalized = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  return isValidTimePart(normalized) ? normalized : '';
}

function eventToLocalParts(eventData) {
  const start = new Date(eventData.startDateTime);
  const end = new Date(eventData.endDateTime);
  return {
    title: eventData.title,
    date: Utilities.formatDate(start, CONFIG.timeZone, 'yyyy-MM-dd'),
    startTime: Utilities.formatDate(start, CONFIG.timeZone, 'HH:mm'),
    endTime: Utilities.formatDate(end, CONFIG.timeZone, 'HH:mm')
  };
}

function isEventEditCommand(message) {
  return /^(?:subject|title|change\s+subject|new\s+subject|נושא|כותרת|נושא\s+חדש|שינוי\s+נושא|שנה\s+נושא|date|change\s+date|new\s+date|תאריך|תאריך\s+חדש|שינוי\s+תאריך|שנה\s+תאריך|time|change\s+time|new\s+time|שעה|זמן|שעה\s+חדשה|זמן\s+חדש|שינוי\s+שעה|שינוי\s+זמן|שנה\s+שעה)\s*:/i.test(
    String(message || '').trim()
  );
}

function pendingEventActiveMessage(eventData) {
  return [
    'יש אירוע שממתין לאישור או תיקון.',
    '',
    formatEventConfirmation(eventData),
    '',
    'כדי לשנות אותו צריך לשלוח תיקון בפורמט:',
    'נושא חדש: פגישה עם אור והלני',
    'תאריך חדש: 25/06/2026',
    'שינוי שעה: מ 14:00 עד 15:30',
    '',
    'או לשלוח כן לאישור / בטל לביטול.'
  ].join('\n');
}

function eventEditHelpMessage() {
  return [
    'אפשר לתקן את האירוע לפני השמירה:',
    'נושא חדש: פגישה עם אור והלני',
    'תאריך חדש: 25/06/2026',
    'שינוי שעה: מ 14:00 עד 15:30',
    '',
    'אפשר גם באנגלית:',
    'subject: New subject',
    'date: 25/06/2026',
    'time: from 14:00 to 15:30'
  ].join('\n');
}

function extractEventData(text, base64Image, mediaType) {
  const referenceDate = Utilities.formatDate(new Date(), CONFIG.timeZone, 'yyyy-MM-dd');
  const instructions = [
    'Extract a calendar event from the user message or invitation image.',
    `The reference date is ${referenceDate} and the IANA timezone is ${CONFIG.timeZone}.`,
    'Interpret relative Hebrew and English dates using that reference date.',
    'Do not invent a date or start time. Put missing required fields in missingFields.',
    'Use date format YYYY-MM-DD and time format HH:mm.',
    'If no end time is provided, return an empty endTime.',
    'Classify ordinary conversation, questions, and jokes as not_an_event.',
    'Keep the event title concise. Preserve useful notes in description.'
  ].join('\n');

  const userContent = [{ type: 'text', text: text }];
  if (base64Image && mediaType) {
    userContent.push({
      type: 'image_url',
      image_url: {
        url: `data:${mediaType};base64,${base64Image}`,
        detail: 'high'
      }
    });
  }

  return callOpenAiStructured([
    { role: 'system', content: instructions },
    { role: 'user', content: userContent }
  ], EVENT_SCHEMA);
}

function callOpenAiStructured(messages, schema) {
  const apiKey = getRequiredProperty('OPENAI_API_KEY');
  const payload = {
    model: CONFIG.openAiModel,
    messages: messages,
    response_format: {
      type: 'json_schema',
      json_schema: schema
    }
  };

  const response = fetchWithRetry('https://api.openai.com/v1/chat/completions', {
    method: 'post',
    contentType: 'application/json',
    headers: {
      Authorization: `Bearer ${apiKey}`
    },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  }, 3);

  const responseCode = response.getResponseCode();
  const responseText = response.getContentText();
  if (responseCode < 200 || responseCode >= 300) {
    throw new Error(`OpenAI request failed (${responseCode}): ${truncateForLog(responseText)}`);
  }

  const result = JSON.parse(responseText);
  const choice = result.choices && result.choices[0];
  const message = choice && choice.message;
  if (!message || !message.content) {
    throw new Error('OpenAI returned no structured content.');
  }

  return JSON.parse(message.content);
}

function normalizeAndValidateEvent(rawEvent) {
  const title = sanitizeText(rawEvent.title, 160);
  const description = sanitizeText(rawEvent.description, 2000);
  const location = sanitizeText(rawEvent.location, 300);
  const date = String(rawEvent.date || '').trim();
  const startTime = String(rawEvent.startTime || '').trim();
  const endTime = String(rawEvent.endTime || '').trim();

  if (!title || !isValidDatePart(date) || !isValidTimePart(startTime)) {
    throw new Error('Missing or invalid event fields.');
  }

  const start = parseLocalDateTime(date, startTime);
  const end = endTime
    ? parseLocalDateTime(date, endTime)
    : new Date(start.getTime() + CONFIG.defaultEventMinutes * 60 * 1000);

  if (isNaN(start.getTime()) || isNaN(end.getTime())) {
    throw new Error('Invalid event date.');
  }

  if (end <= start) {
    throw new Error('Event end must be after its start.');
  }

  const durationHours = (end.getTime() - start.getTime()) / (60 * 60 * 1000);
  if (durationHours > 24) {
    throw new Error('Timed events cannot exceed 24 hours.');
  }

  const maxFuture = new Date();
  maxFuture.setFullYear(maxFuture.getFullYear() + 5);
  if (start > maxFuture) {
    throw new Error('Event is too far in the future.');
  }

  return {
    title: title,
    description: description,
    location: location,
    startDateTime: start.toISOString(),
    endDateTime: end.toISOString()
  };
}

function parseLocalDateTime(date, time) {
  const parsed = new Date(`${date}T${time}:00${getTimeZoneOffset(date, time)}`);
  const roundTrip = Utilities.formatDate(parsed, CONFIG.timeZone, 'yyyy-MM-dd HH:mm');
  if (roundTrip !== `${date} ${time}`) {
    throw new Error('The local date/time does not exist in the configured timezone.');
  }
  return parsed;
}

function getTimeZoneOffset(date, time) {
  const approximateUtc = new Date(`${date}T${time}:00Z`);
  return Utilities.formatDate(approximateUtc, CONFIG.timeZone, 'XXX');
}

function createCalendarEvent(data) {
  const calendar = CalendarApp.getCalendarById(getRequiredProperty('CALENDAR_ID'));
  if (!calendar) {
    throw new Error('Configured calendar was not found.');
  }

  return calendar.createEvent(
    data.title,
    new Date(data.startDateTime),
    new Date(data.endDateTime),
    {
      description: data.description,
      location: data.location
    }
  );
}

function findDuplicateEvent(data) {
  const calendar = CalendarApp.getCalendarById(getRequiredProperty('CALENDAR_ID'));
  if (!calendar) {
    throw new Error('Configured calendar was not found.');
  }

  const start = new Date(data.startDateTime);
  const windowMs = CONFIG.duplicateWindowMinutes * 60 * 1000;
  const events = calendar.getEvents(
    new Date(start.getTime() - windowMs),
    new Date(start.getTime() + windowMs)
  );

  const normalizedTitle = normalizeComparableText(data.title);
  return events.find(function(event) {
    return normalizeComparableText(event.getTitle()) === normalizedTitle &&
      Math.abs(event.getStartTime().getTime() - start.getTime()) <= windowMs;
  }) || null;
}

function formatEventConfirmation(eventData) {
  const start = new Date(eventData.startDateTime);
  const end = new Date(eventData.endDateTime);
  const date = Utilities.formatDate(start, CONFIG.timeZone, 'dd/MM/yyyy');
  const startTime = Utilities.formatDate(start, CONFIG.timeZone, 'HH:mm');
  const endTime = Utilities.formatDate(end, CONFIG.timeZone, 'HH:mm');
  const location = eventData.location ? `\n📍 ${eventData.location}` : '';

  return [
    `להוסיף את "${eventData.title}" ליומן?`,
    `📅 ${date}`,
    `🕐 ${startTime}–${endTime}${location}`,
    '',
    'השב/י כן או YES לאישור, לא או CANCEL לביטול.',
    '',
    'לתיקון לפני השמירה:',
    'נושא חדש: פגישה עם אור והלני',
    'תאריך חדש: 25/06/2026',
    'שינוי שעה: מ 14:00 עד 15:30'
  ].join('\n');
}

function handleContactRequest(message) {
  if (!message) {
    return contactHelpMessage();
  }

  try {
    const contact = extractContactFromOpenAI(message);
    const validation = validateAndNormalizeContact(contact);
    if (!validation.valid) {
      return `${contactHelpMessage()}\n\nבעיה: ${validation.error}`;
    }

    const existing = findExistingContact(validation.contact);
    if (existing) {
      return `ℹ️ איש הקשר "${displayContactName(validation.contact)}" כבר קיים.`;
    }

    const result = createContact(validation.contact);
    if (result.groupAssignmentFailed) {
      return `✅ איש הקשר "${displayContactName(validation.contact)}" נוצר, אך לא נוסף לתווית.`;
    }
    return `✅ איש הקשר "${displayContactName(validation.contact)}" נוצר בהצלחה.`;
  } catch (error) {
    logError('contact_create_failed', error);
    return '⚠️ לא הצלחתי ליצור את איש הקשר. נא לבדוק את הפרטים ולנסות שוב.';
  }
}

function startContactWizard(from) {
  deletePendingEvent(from);
  storeContactWizard(from, {
    step: 'name',
    contact: {
      firstName: '',
      lastName: '',
      phoneNumber: '',
      email: '',
      company: '',
      label: ''
    },
    labels: []
  });
  logEvent('contact_wizard_started', { sender: hashForLog(from) });
  return [
    '👤 יצירת איש קשר חדש',
    '',
    'הכניסו שם מלא (חובה).',
    'לביטול בכל שלב: בטל או CANCEL'
  ].join('\n');
}

function handleContactWizardInput(body, from, wizard) {
  const command = String(body || '').trim().toLowerCase();
  if (isCancelCommand(command)) {
    deleteContactWizard(from);
    logEvent('contact_wizard_cancelled', { sender: hashForLog(from) });
    return 'יצירת איש הקשר בוטלה.';
  }

  if (!body) return contactWizardPrompt(wizard);

  if (wizard.step === 'name') {
    const name = splitContactName(body);
    if (!name.firstName && !name.lastName) {
      return '⚠️ השם אינו תקין. הכניסו שם מלא (חובה).';
    }
    wizard.contact.firstName = name.firstName;
    wizard.contact.lastName = name.lastName;
    wizard.step = 'phone';
    storeContactWizard(from, wizard);
    return 'הכניסו מספר טלפון (חובה), לדוגמה: 0501234567 או +972501234567';
  }

  if (wizard.step === 'phone') {
    const phoneNumber = normalizePhoneNumber(body);
    if (!phoneNumber) {
      return '⚠️ מספר הטלפון אינו תקין. נסו שוב בפורמט 0501234567 או +972501234567.';
    }
    wizard.contact.phoneNumber = phoneNumber;
    wizard.step = 'email';
    storeContactWizard(from, wizard);
    return 'הכניסו כתובת אימייל (לא חובה).\nכדי להשאיר ריק: דלג או SKIP';
  }

  if (wizard.step === 'email') {
    if (isSkipCommand(command)) {
      wizard.contact.email = '';
    } else {
      const email = String(body).trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return '⚠️ כתובת האימייל אינה תקינה. נסו שוב, או כתבו דלג.';
      }
      wizard.contact.email = email;
    }
    wizard.step = 'company';
    storeContactWizard(from, wizard);
    return 'הכניסו שם חברה (לא חובה).\nכדי להשאיר ריק: דלג או SKIP';
  }

  if (wizard.step === 'company') {
    wizard.contact.company = isSkipCommand(command) ? '' : sanitizeText(body, 200);
    const labels = listContactGroupsBySize();
    wizard.labels = labels;
    wizard.labelPage = 0;
    wizard.step = 'label';
    storeContactWizard(from, wizard);
    return formatContactLabelPrompt(labels, wizard.labelPage);
  }

  if (wizard.step === 'label') {
    if (isShowMoreCommand(command)) {
      const nextPage = (wizard.labelPage || 0) + 1;
      if (nextPage * 8 >= (wizard.labels || []).length) {
        return `אין תוויות נוספות.\n\n${formatContactLabelPrompt(wizard.labels || [], wizard.labelPage || 0)}`;
      }
      wizard.labelPage = nextPage;
      storeContactWizard(from, wizard);
      return formatContactLabelPrompt(wizard.labels || [], wizard.labelPage);
    }

    const label = resolveContactLabel(body, wizard.labels || []);
    if (!label) {
      return `⚠️ יש לבחור תווית קיימת או ליצור חדשה.\n\n${formatContactLabelPrompt(wizard.labels || [], wizard.labelPage || 0)}`;
    }
    wizard.contact.label = label;
    return finishContactWizard(from, wizard.contact);
  }

  deleteContactWizard(from);
  return '⚠️ תהליך יצירת איש הקשר פג. שלחו "add contact" כדי להתחיל מחדש.';
}

function finishContactWizard(from, contact) {
  try {
    const validation = validateAndNormalizeContact(contact);
    if (!validation.valid) {
      deleteContactWizard(from);
      return `⚠️ ${validation.error}\nשלחו "add contact" כדי להתחיל מחדש.`;
    }

    const existing = findExistingContact(validation.contact);
    if (existing) {
      deleteContactWizard(from);
      return `ℹ️ איש הקשר "${displayContactName(validation.contact)}" כבר קיים.`;
    }

    const result = createContact(validation.contact);
    deleteContactWizard(from);
    logEvent('contact_wizard_completed', { sender: hashForLog(from) });
    if (result.groupAssignmentFailed) {
      return `✅ איש הקשר "${displayContactName(validation.contact)}" נוצר, אך לא נוסף לתווית.`;
    }
    return `✅ איש הקשר "${displayContactName(validation.contact)}" נוצר ונוסף לתווית "${validation.contact.label}".`;
  } catch (error) {
    logError('contact_wizard_create_failed', error, { sender: hashForLog(from) });
    return '⚠️ לא הצלחתי ליצור את איש הקשר. הפרטים נשמרו זמנית; נסו לשלוח שוב את התווית.';
  }
}

function contactWizardPrompt(wizard) {
  if (wizard.step === 'name') return 'הכניסו שם מלא (חובה).';
  if (wizard.step === 'phone') return 'הכניסו מספר טלפון (חובה).';
  if (wizard.step === 'email') return 'הכניסו אימייל, או דלג.';
  if (wizard.step === 'company') return 'הכניסו שם חברה, או דלג.';
  if (wizard.step === 'label') {
    return formatContactLabelPrompt(wizard.labels || [], wizard.labelPage || 0);
  }
  return 'שלחו "add contact" כדי להתחיל מחדש.';
}

function splitContactName(value) {
  const fullName = sanitizeText(value, 200);
  const parts = fullName.split(/\s+/).filter(Boolean);
  return {
    firstName: parts.shift() || '',
    lastName: parts.join(' ')
  };
}

function listContactGroupsBySize() {
  const groupsByName = {};
  let pageToken;
  do {
    const options = { pageSize: 1000 };
    if (pageToken) options.pageToken = pageToken;
    const result = People.ContactGroups.list(options);
    (result.contactGroups || []).forEach(function(group) {
      const name = sanitizeText(group.formattedName || group.name, 100);
      if (name) {
        groupsByName[normalizeComparableText(name)] = {
          name: name,
          memberCount: Number(group.memberCount || 0)
        };
      }
    });
    pageToken = result.nextPageToken;
  } while (pageToken);
  return Object.keys(groupsByName)
    .map(function(key) { return groupsByName[key]; })
    .sort(function(a, b) {
      return b.memberCount - a.memberCount || a.name.localeCompare(b.name);
    });
}

function formatContactLabelPrompt(labels, page) {
  const pageSize = 8;
  const currentPage = Math.max(0, page || 0);
  const start = currentPage * pageSize;
  const visibleLabels = labels.slice(start, start + pageSize);
  const lines = ['בחרו תווית לאיש הקשר (חובה):'];
  if (visibleLabels.length > 0) {
    visibleLabels.forEach(function(label, index) {
      const item = normalizeContactLabelItem(label);
      lines.push(`${start + index + 1}. ${item.name} (${item.memberCount})`);
    });
    if (start + visibleLabels.length < labels.length) {
      lines.push('');
      lines.push('לתוויות נוספות: הצג עוד');
    }
  } else {
    lines.push('אין עדיין תוויות זמינות.');
  }
  lines.push('');
  lines.push('ליצירת תווית חדשה: חדש: שם התווית');
  return lines.join('\n');
}

function resolveContactLabel(value, labels) {
  const input = sanitizeText(value, 100);
  const newLabelMatch = input.match(/^(?:חדש|new)\s*:\s*(.+)$/i);
  if (newLabelMatch) return sanitizeText(newLabelMatch[1], 100);

  if (/^\d+$/.test(input)) {
    const index = parseInt(input, 10) - 1;
    return labels[index] ? normalizeContactLabelItem(labels[index]).name : '';
  }

  const normalizedInput = normalizeComparableText(input);
  const matchingLabel = labels.find(function(label) {
    return normalizeComparableText(normalizeContactLabelItem(label).name) === normalizedInput;
  });
  return matchingLabel ? normalizeContactLabelItem(matchingLabel).name : '';
}

function normalizeContactLabelItem(label) {
  if (typeof label === 'string') {
    return { name: label, memberCount: 0 };
  }
  return {
    name: sanitizeText(label && label.name, 100),
    memberCount: Number(label && label.memberCount || 0)
  };
}

function isShowMoreCommand(command) {
  return ['הצג עוד', 'עוד', 'show more', 'more'].indexOf(command) !== -1;
}

function extractContactFromOpenAI(message) {
  return callOpenAiStructured([
    {
      role: 'system',
      content: [
        'Extract contact information from Hebrew or English text.',
        'Do not invent missing values.',
        'Keep phone numbers in international format when a country code is supplied.'
      ].join('\n')
    },
    { role: 'user', content: message }
  ], CONTACT_SCHEMA);
}

function validateAndNormalizeContact(rawContact) {
  if (!rawContact) {
    return { valid: false, error: 'לא נמצאו פרטים.' };
  }

  const contact = {
    firstName: sanitizeText(rawContact.firstName, 100),
    lastName: sanitizeText(rawContact.lastName, 100),
    company: sanitizeText(rawContact.company, 200),
    phoneNumber: normalizePhoneNumber(rawContact.phoneNumber),
    email: String(rawContact.email || '').trim().toLowerCase(),
    label: sanitizeText(rawContact.label, 100)
  };

  if (!contact.firstName && !contact.lastName) {
    return { valid: false, error: 'חסר שם.' };
  }

  if (!contact.phoneNumber) {
    return { valid: false, error: 'מספר הטלפון אינו תקין.' };
  }

  if (contact.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact.email)) {
    return { valid: false, error: 'כתובת האימייל אינה תקינה.' };
  }

  return { valid: true, contact: contact };
}

function normalizePhoneNumber(value) {
  const raw = String(value || '').trim();
  if (!raw) {
    return '';
  }

  let normalized = raw.replace(/[^\d+]/g, '');
  if (normalized.startsWith('00')) {
    normalized = '+' + normalized.substring(2);
  }

  if (!normalized.startsWith('+')) {
    const defaultCountryCode = SCRIPT_PROPERTIES.getProperty('DEFAULT_COUNTRY_CODE') || '+972';
    normalized = normalized.replace(/^0/, '');
    normalized = defaultCountryCode + normalized;
  }

  return /^\+[1-9]\d{7,14}$/.test(normalized) ? normalized : '';
}

function findExistingContact(contact) {
  let pageToken;
  do {
    const options = {
      personFields: 'names,phoneNumbers,emailAddresses',
      pageSize: 1000
    };
    if (pageToken) {
      options.pageToken = pageToken;
    }

    const result = People.People.Connections.list('people/me', options);
    const connections = result.connections || [];
    const match = connections.find(function(person) {
      const phones = person.phoneNumbers || [];
      const emails = person.emailAddresses || [];
      const phoneMatch = phones.some(function(phone) {
        return normalizePhoneNumber(phone.value) === contact.phoneNumber;
      });
      const emailMatch = contact.email && emails.some(function(email) {
        return String(email.value || '').toLowerCase() === contact.email;
      });
      return phoneMatch || emailMatch;
    });

    if (match) {
      return match;
    }
    pageToken = result.nextPageToken;
  } while (pageToken);

  return null;
}

function createContact(contact) {
  const resource = {
    names: [{
      givenName: contact.firstName,
      familyName: contact.lastName
    }],
    phoneNumbers: [{ value: contact.phoneNumber }]
  };

  if (contact.email) {
    resource.emailAddresses = [{ value: contact.email }];
  }
  if (contact.company) {
    resource.organizations = [{ name: contact.company }];
  }

  const created = People.People.createContact(resource);
  let groupAssignmentFailed = false;
  if (contact.label) {
    const lock = LockService.getScriptLock();
    lock.waitLock(10000);
    try {
      const group = getOrCreateContactGroup(contact.label);
      addContactToGroupUsingRest(created.resourceName, group.resourceName);
    } catch (error) {
      groupAssignmentFailed = true;
      logError('contact_group_assignment_failed', error, {
        contactResourceName: created.resourceName
      });
    } finally {
      lock.releaseLock();
    }
  }

  return {
    created: created,
    groupAssignmentFailed: groupAssignmentFailed
  };
}

function getOrCreateContactGroup(labelName) {
  let pageToken;
  do {
    const options = { pageSize: 1000 };
    if (pageToken) {
      options.pageToken = pageToken;
    }
    const result = People.ContactGroups.list(options);
    const groups = result.contactGroups || [];
    const existing = groups.find(function(group) {
      return normalizeComparableText(group.formattedName) === normalizeComparableText(labelName);
    });
    if (existing) {
      return existing;
    }
    pageToken = result.nextPageToken;
  } while (pageToken);

  return People.ContactGroups.create({ contactGroup: { name: labelName } });
}

function addContactToGroupUsingRest(contactResourceName, groupResourceName) {
  const groupId = groupResourceName.split('/')[1];
  const response = UrlFetchApp.fetch(
    `https://people.googleapis.com/v1/contactGroups/${groupId}/members:modify`,
    {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify({ resourceNamesToAdd: [contactResourceName] }),
      headers: {
        Authorization: `Bearer ${ScriptApp.getOAuthToken()}`
      },
      muteHttpExceptions: true
    }
  );

  if (response.getResponseCode() >= 400) {
    throw new Error(`Contact created, but group assignment failed: ${truncateForLog(response.getContentText())}`);
  }
}

function fetchTwilioMedia(mediaUrl) {
  const accountSid = getRequiredProperty('TWILIO_ACCOUNT_SID');
  const authToken = getRequiredProperty('TWILIO_AUTH_TOKEN');
  return UrlFetchApp.fetch(mediaUrl, {
    headers: {
      Authorization: 'Basic ' + Utilities.base64Encode(`${accountSid}:${authToken}`)
    },
    muteHttpExceptions: true,
    followRedirects: true
  });
}

function sendWhatsAppReply(to, message) {
  const accountSid = getRequiredProperty('TWILIO_ACCOUNT_SID');
  const authToken = getRequiredProperty('TWILIO_AUTH_TOKEN');
  const fromNumber = getRequiredProperty('TWILIO_WHATSAPP_NUM');
  const response = fetchWithRetry(
    `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`,
    {
      method: 'post',
      payload: {
        To: to,
        From: fromNumber,
        Body: message
      },
      headers: {
        Authorization: 'Basic ' + Utilities.base64Encode(`${accountSid}:${authToken}`)
      },
      muteHttpExceptions: true
    },
    3
  );

  if (response.getResponseCode() < 200 || response.getResponseCode() >= 300) {
    throw new Error(`Twilio reply failed (${response.getResponseCode()}): ${truncateForLog(response.getContentText())}`);
  }

  let twilioResult = {};
  try {
    twilioResult = JSON.parse(response.getContentText());
  } catch (error) {
    // Delivery should not fail merely because diagnostics could not parse JSON.
  }
  logEvent('twilio_reply_accepted', {
    responseCode: response.getResponseCode(),
    messageSid: twilioResult.sid || '',
    status: twilioResult.status || ''
  });
}

function fetchWithRetry(url, options, attempts) {
  let response;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    response = UrlFetchApp.fetch(url, options);
    const code = response.getResponseCode();
    if (code < 429 || code >= 500 || attempt === attempts) {
      return response;
    }
    Utilities.sleep(Math.pow(2, attempt - 1) * 500);
  }
  return response;
}

function claimMessage(messageSid) {
  const cache = CacheService.getScriptCache();
  const key = `processed:${messageSid}`;
  const lock = LockService.getScriptLock();
  lock.waitLock(5000);
  try {
    if (cache.get(key)) {
      return false;
    }
    cache.put(key, '1', CONFIG.processedMessageTtlSeconds);
    return true;
  } finally {
    lock.releaseLock();
  }
}

function storePendingEvent(from, eventData) {
  CacheService.getScriptCache().put(
    pendingEventKey(from),
    JSON.stringify(eventData),
    CONFIG.pendingEventTtlSeconds
  );
}

function getPendingEvent(from) {
  const value = CacheService.getScriptCache().get(pendingEventKey(from));
  if (!value) {
    return null;
  }
  try {
    return JSON.parse(value);
  } catch (error) {
    deletePendingEvent(from);
    return null;
  }
}

function deletePendingEvent(from) {
  CacheService.getScriptCache().remove(pendingEventKey(from));
  deletePendingEventEdit(from);
}

function pendingEventKey(from) {
  return `pending:${hashForLog(from)}`;
}

function storePendingEventEdit(from, editState) {
  CacheService.getScriptCache().put(
    pendingEventEditKey(from),
    JSON.stringify(editState),
    CONFIG.pendingEventTtlSeconds
  );
}

function getPendingEventEdit(from) {
  const value = CacheService.getScriptCache().get(pendingEventEditKey(from));
  if (!value) {
    return null;
  }
  try {
    return JSON.parse(value);
  } catch (error) {
    deletePendingEventEdit(from);
    return null;
  }
}

function deletePendingEventEdit(from) {
  CacheService.getScriptCache().remove(pendingEventEditKey(from));
}

function pendingEventEditKey(from) {
  return `pendingEdit:${hashForLog(from)}`;
}

function storeContactWizard(from, wizard) {
  CacheService.getScriptCache().put(
    contactWizardKey(from),
    JSON.stringify(wizard),
    CONFIG.contactWizardTtlSeconds
  );
}

function getContactWizard(from) {
  const value = CacheService.getScriptCache().get(contactWizardKey(from));
  if (!value) return null;
  try {
    return JSON.parse(value);
  } catch (error) {
    deleteContactWizard(from);
    return null;
  }
}

function deleteContactWizard(from) {
  CacheService.getScriptCache().remove(contactWizardKey(from));
}

function contactWizardKey(from) {
  return `contact-wizard:${hashForLog(from)}`;
}

function isContactWizardStart(command) {
  return ['add contact', 'הוסף איש קשר'].indexOf(command) !== -1;
}

function isSkipCommand(command) {
  return ['skip', 'דלג', '-', 'ריק'].indexOf(command) !== -1;
}

function isAllowedSender(from) {
  if (!from) {
    return false;
  }
  return getAllowedNumbers().indexOf(from) !== -1;
}

function safeIsAllowedSender(from) {
  try {
    return isAllowedSender(from);
  } catch (error) {
    return false;
  }
}

function getAllowedNumbers() {
  return getRequiredProperty('ALLOWED_NUMBERS')
    .split(',')
    .map(function(value) { return value.trim(); })
    .filter(Boolean);
}

function validateConfiguration() {
  const missing = REQUIRED_PROPERTIES.filter(function(name) {
    return !SCRIPT_PROPERTIES.getProperty(name);
  });
  if (missing.length > 0) {
    throw new Error(`Missing Script Properties: ${missing.join(', ')}`);
  }
}

function getRequiredProperty(name) {
  const value = SCRIPT_PROPERTIES.getProperty(name);
  if (!value) {
    throw new Error(`Missing Script Property: ${name}`);
  }
  return value;
}

function isConfirmationCommand(command) {
  return ['yes', 'y', 'כן', 'אישור', 'אשר'].indexOf(command) !== -1;
}

function isCancelCommand(command) {
  return ['no', 'n', 'cancel', 'לא', 'בטל', 'ביטול'].indexOf(command) !== -1;
}

function isValidDatePart(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const parts = value.split('-').map(Number);
  const date = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  return date.getUTCFullYear() === parts[0] &&
    date.getUTCMonth() === parts[1] - 1 &&
    date.getUTCDate() === parts[2];
}

function isValidTimePart(value) {
  if (!/^\d{2}:\d{2}$/.test(value)) {
    return false;
  }
  const parts = value.split(':').map(Number);
  return parts[0] >= 0 && parts[0] <= 23 && parts[1] >= 0 && parts[1] <= 59;
}

function sanitizeText(value, maxLength) {
  return String(value || '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .substring(0, maxLength);
}

function normalizeComparableText(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function hashForLog(value) {
  if (!value) {
    return '';
  }
  const digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    value,
    Utilities.Charset.UTF_8
  );
  return Utilities.base64EncodeWebSafe(digest).substring(0, 12);
}

function truncateForLog(value) {
  return String(value || '').substring(0, 500);
}

function logEvent(name, details) {
  const record = {
    severity: 'INFO',
    event: name,
    details: details || {}
  };
  console.log(JSON.stringify(record));
  writePersistentLog(record);
}

function logError(name, error, details) {
  const record = {
    severity: 'ERROR',
    event: name,
    message: redactSensitiveText(error && error.message ? error.message : String(error)),
    details: details || {}
  };
  console.error(JSON.stringify(record));
  writePersistentLog(record);
}

/** Run once from the Apps Script editor to create the private log sheet. */
function setupPersistentLogging() {
  const existingId = SCRIPT_PROPERTIES.getProperty('LOG_SPREADSHEET_ID');
  if (existingId) {
    const existingSpreadsheet = SpreadsheetApp.openById(existingId);
    ensureLogSheet(existingSpreadsheet);
    writePersistentLog({ severity: 'INFO', event: 'logging_setup_verified', details: {} });
    console.log(`Persistent logging already configured: ${existingSpreadsheet.getUrl()}`);
    return existingSpreadsheet.getUrl();
  }

  const spreadsheet = SpreadsheetApp.create('WhatsApp Calendar Bot Logs');
  SCRIPT_PROPERTIES.setProperty('LOG_SPREADSHEET_ID', spreadsheet.getId());
  ensureLogSheet(spreadsheet);
  writePersistentLog({ severity: 'INFO', event: 'logging_setup_completed', details: {} });
  console.log(`Persistent logging configured: ${spreadsheet.getUrl()}`);
  return spreadsheet.getUrl();
}

function writePersistentLog(record) {
  const spreadsheetId = SCRIPT_PROPERTIES.getProperty('LOG_SPREADSHEET_ID');
  if (!spreadsheetId) return;

  try {
    const lock = LockService.getScriptLock();
    lock.waitLock(5000);
    try {
      const spreadsheet = SpreadsheetApp.openById(spreadsheetId);
      const sheet = ensureLogSheet(spreadsheet);
      sheet.appendRow([
        new Date(),
        record.severity || 'INFO',
        sanitizeText(record.event, 100),
        redactSensitiveText(record.message || ''),
        truncateForLog(JSON.stringify(record.details || {}))
      ]);
    } finally {
      lock.releaseLock();
    }
  } catch (loggingError) {
    console.error(JSON.stringify({
      severity: 'ERROR',
      event: 'persistent_logging_failed',
      message: redactSensitiveText(loggingError.message || String(loggingError))
    }));
  }
}

function ensureLogSheet(spreadsheet) {
  let sheet = spreadsheet.getSheetByName(CONFIG.logSheetName);
  if (!sheet) sheet = spreadsheet.insertSheet(CONFIG.logSheetName);

  if (sheet.getLastRow() === 0) {
    sheet.appendRow(['Timestamp', 'Severity', 'Event', 'Message', 'Details']);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, 5).setFontWeight('bold');
    sheet.setColumnWidth(1, 180);
    sheet.setColumnWidth(2, 90);
    sheet.setColumnWidth(3, 220);
    sheet.setColumnWidth(4, 500);
    sheet.setColumnWidth(5, 500);
  }
  return sheet;
}

function redactSensitiveText(value) {
  return truncateForLog(value)
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/AC[a-f0-9]{32}/gi, 'AC[REDACTED]')
    .replace(/whatsapp:\+\d{8,15}/gi, 'whatsapp:[REDACTED]')
    .replace(/\+\d{8,15}/g, '[PHONE REDACTED]');
}

function missingFieldsMessage(fields) {
  const labels = {
    title: 'שם האירוע',
    date: 'תאריך',
    startTime: 'שעת התחלה'
  };
  const missing = fields.map(function(field) {
    return labels[field] || field;
  }).join(', ');
  return `⛔ חסרים פרטים: ${missing}. נא לשלוח אותם בהודעה חדשה.`;
}

function displayContactName(contact) {
  return [contact.firstName, contact.lastName].filter(Boolean).join(' ');
}

function contactHelpMessage() {
  return 'שלחו: Add contact: שם, טלפון, אימייל, חברה, תווית. אפשר גם "הוסף איש קשר:". רק שם וטלפון הם חובה.';
}

function helpMessage() {
  return [
    'אפשר לשלוח:',
    '📅 אירוע: "פגישה עם דנה ביום חמישי ב־15:30"',
    '📷 תמונה של הזמנה',
    '👤 add contact — יצירת איש קשר שלב אחר שלב',
    '👤 Add contact: Name, +972..., email, company, label',
    '👤 הוסף איש קשר: שם, טלפון, אימייל, חברה, תווית',
    '',
    'אירועים מתווספים רק לאחר אישור כן / YES.',
    'בתהליך איש קשר אפשר לכתוב בטל / CANCEL בכל שלב.'
  ].join('\n');
}

function webhookResponse() {
  return ContentService.createTextOutput('OK')
    .setMimeType(ContentService.MimeType.TEXT);
}
