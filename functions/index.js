const { onRequest } = require("firebase-functions/v2/https");
const admin = require("firebase-admin");
const express = require("express");
const cors = require("cors");
const axios = require("axios");

// Only load .env locally (not needed in Cloud Functions production)
try { require("dotenv").config(); } catch (e) { /* dotenv optional */ }

// Initialize Firebase Admin
if (admin.apps.length === 0) {
  admin.initializeApp();
}

const db = admin.firestore();
const app = express();

app.use(cors({ origin: true }));
app.use(express.json());

// Helper to generate a unique Ticket ID (e.g., BOU-A1B2-C3D4)
function generateRandomCode(length = 4) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  let result = "";
  for (let i = 0; i < length; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
}

async function createUniqueTicketId() {
  let isUnique = false;
  let ticketId = "";
  let attempts = 0;

  while (!isUnique && attempts < 10) {
    const part1 = generateRandomCode(4);
    const part2 = generateRandomCode(4);
    ticketId = `BOU-${part1}-${part2}`;

    const doc = await db.collection("tickets").doc(ticketId).get();
    if (!doc.exists) {
      isUnique = true;
    }
    attempts++;
  }

  return ticketId;
}

// Middleware helper to check passcode
function verifyPasscode(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Unauthorized: Missing or invalid token format" });
  }
  const token = authHeader.split(" ")[1];
  const requiredPasscode = process.env.STAFF_PASSCODE || "4268";
  if (token !== requiredPasscode) {
    return res.status(401).json({ error: "Unauthorized: Invalid passcode" });
  }
  next();
}

// Route: GHL Webhook
app.post("/ghl-webhook", async (req, res) => {
  try {
    const body = req.body || {};
    console.log("Received GHL webhook payload:", JSON.stringify(body));

    const contactId = body.contact_id || body.contactId || body.id;
    if (!contactId) {
      return res.status(400).json({ error: "Missing GHL contact ID" });
    }

    const eventId = req.query.eventId || body.eventId || "boucle_payro";

    // Check if a ticket already exists for this contact and event
    const existingTickets = await db.collection("tickets")
      .where("ghlContactId", "==", contactId)
      .where("eventId", "==", eventId)
      .limit(1)
      .get();

    if (!existingTickets.empty) {
      const existingTicket = existingTickets.docs[0].data();
      console.log(`Ticket already exists for contact ${contactId} on event ${eventId}: ${existingTicket.id}`);
      
      // Update GHL to ensure the contact fields reflect this ticket
      const ticketIdKey = process.env.GHL_TICKET_ID_KEY || "boucl_ticket_id";
      const qrUrlKey = process.env.GHL_QR_URL_KEY || "boucl_qr_code_url";
      
      // Find companion tickets for this parent ticket
      const compSnapshot = await db.collection("tickets")
        .where("parentTicketId", "==", existingTicket.id)
        .get();
        
      let ticketIdValue = existingTicket.id;
      if (!compSnapshot.empty) {
        const ticketIds = [existingTicket.id];
        compSnapshot.forEach(doc => {
          ticketIds.push(doc.id);
        });
        ticketIdValue = ticketIds.join(", ");
      }
      
      const qrUrlValue = `https://us-central1-inhaus-brain-full-prod.cloudfunctions.net/api/qrcodes/${existingTicket.id}.png`;
      
      const accessToken = process.env.GHL_ACCESS_TOKEN;
      if (accessToken) {
        try {
          const axios = require("/Users/nicolasnorton/Documents/Boucle de Payro/functions/node_modules/axios");
          await axios.put(`https://services.leadconnectorhq.com/contacts/${contactId}`, {
            customFields: [
              { key: ticketIdKey, value: ticketIdValue },
              { key: qrUrlKey, value: qrUrlValue },
            ]
          }, {
            headers: {
              Authorization: `Bearer ${accessToken}`,
              Version: "2023-02-21",
              "Content-Type": "application/json",
            }
          });
          console.log(`Updated existing GHL fields for contact ${contactId}`);
        } catch (ghlError) {
          console.error("Failed to update GHL custom fields for existing ticket:", ghlError.response?.data || ghlError.message);
        }
      }
      
      return res.status(200).json({
        success: true,
        message: "Existing ticket returned",
        ticket: existingTicket
      });
    }

    // Generate unique Ticket ID
    const ticketId = await createUniqueTicketId();
    const qrUrl = `https://us-central1-inhaus-brain-full-prod.cloudfunctions.net/api/qrcodes/${ticketId}.png`;

    // Construct Guest Details
    const firstName = body.first_name || body.firstName || "";
    const lastName = body.last_name || body.lastName || "";
    const guestName = `${firstName} ${lastName}`.trim() || "Invited Guest";
    const guestEmail = body.email || body.guestEmail || "";
    const guestPhone = body.phone || body.guestPhone || "";
    const company = body.company_name || body.company || "";

    // Store in Firestore using Write Batch
    const batch = db.batch();
    const ticketRef = db.collection("tickets").doc(ticketId);
    const ticketData = {
      id: ticketId,
      guestName,
      guestEmail,
      guestPhone,
      company,
      eventId,
      ghlContactId: contactId,
      status: "issued",
      issuedAt: new Date().toISOString(),
      checkedInAt: null,
    };

    batch.set(ticketRef, ticketData);
    console.log(`Ticket ${ticketId} staged in batch for GHL Contact ${contactId}`);

    // Check for companion guests using existing fields in GHL
    const companionTickets = [];
    
    // Parse companion names from Acompañante Payró (acompaante/acompante/acompanante) or standard payload fields
    let companionNames = [];
    let extraGuestsCount = 0;
    const rawCompanions = [];
    
    // Support literal GHL webhook keys
    if (body["Acompañante Payró"]) rawCompanions.push(body["Acompañante Payró"]);
    if (body["Acompañante"]) rawCompanions.push(body["Acompañante"]);
    if (body["Acompañante karl"]) rawCompanions.push(body["Acompañante karl"]);
    
    // Snake_case keys as fallback
    if (body.acompaante) rawCompanions.push(body.acompaante);
    if (body.acompante) rawCompanions.push(body.acompante);
    if (body.acompanante) rawCompanions.push(body.acompanante);
    if (body.acompaante_karl) rawCompanions.push(body.acompaante_karl);
    if (body.acompanante_karl) rawCompanions.push(body.acompanante_karl);
    if (body.acompanante_payro) rawCompanions.push(body.acompanante_payro);
    if (body.acompanante_1_nombre) rawCompanions.push(body.acompanante_1_nombre);
    if (body.acompanante_2_nombre) rawCompanions.push(body.acompanante_2_nombre);

    const combinedRaw = rawCompanions.map(c => c.toString().trim()).join(", ").trim();
    if (combinedRaw) {
      if (/^\d+$/.test(combinedRaw)) {
        const val = parseInt(combinedRaw, 10) || 0;
        if (val > 1) {
          extraGuestsCount = val - 1; // subtract main guest
        }
      } else {
        // Normalize separating by " y " or " Y " to commas
        const normalized = combinedRaw.replace(/\s+y\s+/gi, ", ");
        companionNames = normalized
          .split(/[,;\n\r]+/)
          .map(name => name.trim())
          .filter(name => name.length > 0);
        
        // Filter out any numeric fields that might represent quantity
        companionNames = companionNames.filter(name => {
          if (/^\d+$/.test(name)) {
            const val = parseInt(name, 10) || 0;
            const compVal = val > 1 ? val - 1 : 0; // subtract main guest
            if (compVal > extraGuestsCount) {
              extraGuestsCount = compVal;
            }
            return false;
          }
          return true;
        });
      }
    }

    // Check Numero de invitados Payró and ¿Cuántos invitados aprox. serían?
    const numInvitadosRaw = 
      body["Numero de invitados Payró"] || 
      body["¿Cuántos invitados aprox. serían?"] || 
      body["Cantidad de Invitados"] || 
      body["Cantidad karl"] || 
      body.cantidad_de_invitados || 
      body.cantidad_karl || 
      body.numero_de_invitados || 
      body.numero_invitados || 
      body.numero_de_invitados_payro || 
      body.cuntos_invitados_aprox_seran || 
      "0";
    const numInvitados = parseInt(numInvitadosRaw, 10) || 0;
    
    // Since this number includes the main guest, companion count is numInvitados - 1
    const companionsCountFromNum = numInvitados > 1 ? numInvitados - 1 : 0;

    // Determine final count of companion tickets
    const finalCount = Math.max(companionsCountFromNum, extraGuestsCount, companionNames.length);
    const finalCompanions = [];
    for (let i = 0; i < finalCount; i++) {
      if (i < companionNames.length) {
        finalCompanions.push(companionNames[i]);
      } else {
        finalCompanions.push(`Acompañante ${i + 1} de ${guestName}`);
      }
    }

    // Generate tickets for each companion
    for (let i = 0; i < finalCompanions.length; i++) {
      const compName = finalCompanions[i];
      const compTicketId = await createUniqueTicketId();
      
      const compTicketData = {
        id: compTicketId,
        guestName: compName,
        guestEmail: "",
        guestPhone: "",
        company: company,
        eventId,
        ghlContactId: contactId,
        status: "issued",
        issuedAt: new Date().toISOString(),
        checkedInAt: null,
        isCompanion: true,
        principalName: guestName,
        parentTicketId: ticketId,
      };

      const compTicketRef = db.collection("tickets").doc(compTicketId);
      batch.set(compTicketRef, compTicketData);
      companionTickets.push(compTicketData);
      console.log(`Companion ticket ${compTicketId} staged in batch for ${compName}`);
    }

    // Commit all tickets atomically
    await batch.commit();
    console.log(`Batch commit successful: ${companionTickets.length + 1} tickets created`);

    const ticketIdKey = process.env.GHL_TICKET_ID_KEY || "boucl_ticket_id";
    const qrUrlKey = process.env.GHL_QR_URL_KEY || "boucl_qr_code_url";

    // Format final values to update GHL
    let ticketIdValue = ticketId;
    let qrUrlValue = qrUrl;

    if (companionTickets.length > 0) {
      const ticketIds = [ticketId];
      companionTickets.forEach(comp => {
        ticketIds.push(comp.id);
      });
      ticketIdValue = ticketIds.join(", ");
    }

    const customFieldsToUpdate = [
      { key: ticketIdKey, value: ticketIdValue },
      { key: qrUrlKey, value: qrUrlValue },
    ];

    // Update GHL Contact Custom Fields
    const accessToken = process.env.GHL_ACCESS_TOKEN;

    if (accessToken) {
      try {
        const ghlUrl = `https://services.leadconnectorhq.com/contacts/${contactId}`;
        const ghlPayload = {
          customFields: customFieldsToUpdate,
        };

        await axios.put(ghlUrl, ghlPayload, {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            Version: "2023-02-21",
            "Content-Type": "application/json",
          },
        });
        console.log(`Successfully updated contact ${contactId} in GHL with all generated tickets`);
      } catch (ghlError) {
        console.error("Failed to update GHL contact fields:", ghlError.response?.data || ghlError.message);
        // Don't fail the webhook response because the tickets are already saved in our DB
      }
    } else {
      console.warn("GHL_ACCESS_TOKEN not set. Skipping GHL contact update.");
    }

    return res.status(200).json({
      success: true,
      message: "Tickets created successfully",
      ticket: ticketData,
      qrCodeUrl: qrUrl,
      companions: companionTickets,
    });
  } catch (error) {
    console.error("Error processing webhook:", error);
    return res.status(500).json({ error: "Internal Server Error", message: error.message });
  }
});

// Route: Dynamic QR image generation (combines main and companion QR codes side-by-side)
// Route: Dynamic QR image generation (combines main and companion QR codes side-by-side)
app.get("/qrcodes/:ticketId.png", async (req, res) => {
  try {
    const { ticketId } = req.params;

    // Check Firebase Storage cache first
    const bucket = admin.storage().bucket();
    const fileRef = bucket.file(`qrcodes/${ticketId}.png`);
    
    try {
      const [exists] = await fileRef.exists();
      if (exists) {
        console.log(`Serving cached QR code from Storage for ticket: ${ticketId}`);
        res.type("image/png");
        res.set("Cache-Control", "public, max-age=86400");
        fileRef.createReadStream().pipe(res);
        return;
      }
    } catch (storageError) {
      console.error("Storage cache check failed, falling back to generation:", storageError.message);
    }

    const Jimp = require("jimp");
    const path = require("path");
    const QRCode = require("qrcode");
    
    // Fetch main ticket
    const ticketDoc = await db.collection("tickets").doc(ticketId).get();
    if (!ticketDoc.exists) {
      return res.status(404).send("Ticket not found");
    }
    const mainTicket = ticketDoc.data();
    
    // Find parent principal ticket to load the correct companions group
    let principalTicket = mainTicket;
    if (mainTicket.isCompanion && mainTicket.parentTicketId) {
      const parentDoc = await db.collection("tickets").doc(mainTicket.parentTicketId).get();
      if (parentDoc.exists) {
        principalTicket = parentDoc.data();
      }
    }
    const parentId = principalTicket.id;

    // Fetch companions (same parentTicketId)
    const companions = [];
    const snap = await db.collection("tickets")
      .where("parentTicketId", "==", parentId)
      .get();
    
    snap.forEach(doc => {
      const data = doc.data();
      if (data.id !== principalTicket.id && data.status !== "cancelled") {
        companions.push(data);
      }
    });
    // Sort companions by issuedAt
    companions.sort((a, b) => (a.issuedAt || "").localeCompare(b.issuedAt || ""));

    const allTickets = [principalTicket, ...companions];
    const N = allTickets.length;
    
    const canvasWidth = 700;
    const blockHeight = 800;
    const canvasHeight = blockHeight * N;

    // Create canvas (dark background: 0x121212FF)
    const canvas = new Jimp(canvasWidth, canvasHeight, 0x121212FF);

    // Load local white fonts
    const fontPath32 = path.join(__dirname, "node_modules", "jimp", "fonts", "open-sans", "open-sans-32-white", "open-sans-32-white.fnt");
    const fontPath16 = path.join(__dirname, "node_modules", "jimp", "fonts", "open-sans", "open-sans-16-white", "open-sans-16-white.fnt");
    
    const font32 = await Jimp.loadFont(fontPath32);
    const font16 = await Jimp.loadFont(fontPath16);

    function drawHorizontalLine(image, xStart, xEnd, y, color, thickness = 1) {
      for (let t = 0; t < thickness; t++) {
        for (let x = xStart; x <= xEnd; x++) {
          image.setPixelColor(color, x, y + t);
        }
      }
    }

    function drawVerticalLine(image, x, yStart, yEnd, color, thickness = 1) {
      for (let t = 0; t < thickness; t++) {
        for (let y = yStart; y <= yEnd; y++) {
          image.setPixelColor(color, x + t, y);
        }
      }
    }

    function drawFilledRect(image, xStart, yStart, width, height, color) {
      for (let y = yStart; y < yStart + height; y++) {
        for (let x = xStart; x < xStart + width; x++) {
          image.setPixelColor(color, x, y);
        }
      }
    }

    for (let i = 0; i < N; i++) {
      const t = allTickets[i];
      // Generate QR code locally in memory as PNG buffer
      const qrBuffer = await QRCode.toBuffer(t.id, { width: 360, margin: 1 });
      const qrImage = await Jimp.read(qrBuffer);
      const yOffset = i * blockHeight;
      
      // Card dimensions
      const cardX = 40;
      const cardY = yOffset + 40;
      const cardW = 620;
      const cardH = 720;

      // Draw premium ticket card background (charcoal surface: 0x222222FF)
      drawFilledRect(canvas, cardX, cardY, cardW, cardH, 0x222222FF);

      // Draw thin elegant border (Gold: 0xA68B59FF) with thickness 2
      drawHorizontalLine(canvas, cardX, cardX + cardW - 1, cardY, 0xA68B59FF, 2);
      drawHorizontalLine(canvas, cardX, cardX + cardW - 1, cardY + cardH - 2, 0xA68B59FF, 2);
      drawVerticalLine(canvas, cardX, cardY, cardY + cardH - 1, 0xA68B59FF, 2);
      drawVerticalLine(canvas, cardX + cardW - 2, cardY, cardY + cardH - 1, 0xA68B59FF, 2);

      // Fetch Event details to customize the ticket headers/footers dynamically
      let eventTitle = "P A Y R Ó";
      let eventLocation = "EVENTO DE LANZAMIENTO • CUENCA";
      if (t.eventId) {
        try {
          const eventDoc = await db.collection("events").doc(t.eventId).get();
          if (eventDoc.exists) {
            const eventData = eventDoc.data();
            if (eventData.title) {
              eventTitle = eventData.title.toUpperCase();
            }
            if (eventData.location) {
              eventLocation = `EVENTO DE LANZAMIENTO • ${eventData.location.toUpperCase()}`;
            }
          }
        } catch (eventErr) {
          console.error("Failed to load event details for ticket image:", eventErr.message);
        }
      }

      // Print Header
      const titleWidth = Jimp.measureText(font32, eventTitle);
      const xTitle = Math.max(0, (canvasWidth - titleWidth) / 2);
      canvas.print(font32, xTitle, yOffset + 80, eventTitle);

      // Print Guest Name
      let displayName = t.guestName || "Invitado";
      if (displayName.length > 25) {
        displayName = displayName.substring(0, 22) + "...";
      }
      const nameWidth = Jimp.measureText(font32, displayName);
      const xName = Math.max(0, (canvasWidth - nameWidth) / 2);
      canvas.print(font32, xName, yOffset + 140, displayName);
      
      // Paste QR code centered (170, yOffset + 210)
      canvas.composite(qrImage, 170, yOffset + 210);

      // Frame the QR code with gold border (thickness 2)
      drawHorizontalLine(canvas, 168, 531, yOffset + 208, 0xA68B59FF, 2);
      drawHorizontalLine(canvas, 168, 531, yOffset + 570, 0xA68B59FF, 2);
      drawVerticalLine(canvas, 168, yOffset + 208, yOffset + 571, 0xA68B59FF, 2);
      drawVerticalLine(canvas, 530, yOffset + 208, yOffset + 571, 0xA68B59FF, 2);

      // Print Ticket ID
      const idWidth = Jimp.measureText(font32, t.id);
      const xId = Math.max(0, (canvasWidth - idWidth) / 2);
      canvas.print(font32, xId, yOffset + 600, t.id);

      // Print Access Pass Type
      const accessText = t.isCompanion ? "PASE DE ACOMPAÑANTE" : "PASE DE INVITADO PRINCIPAL";
      const accessWidth = Jimp.measureText(font16, accessText);
      const xAccess = Math.max(0, (canvasWidth - accessWidth) / 2);
      canvas.print(font16, xAccess, yOffset + 650, accessText);

      // Print Event Details
      const footerLabelWidth = Jimp.measureText(font16, eventLocation);
      const xFooterLabel = Math.max(0, (canvasWidth - footerLabelWidth) / 2);
      canvas.print(font16, xFooterLabel, yOffset + 690, eventLocation);
    }

    const buffer = await canvas.getBufferAsync(Jimp.MIME_PNG);
    
    // Save to Storage cache
    try {
      await fileRef.save(buffer, {
        contentType: "image/png",
        metadata: {
          cacheControl: "public, max-age=86400",
        },
      });
      console.log(`Saved generated QR code image to Storage for ticket: ${ticketId}`);
    } catch (saveError) {
      console.error("Failed to save generated QR code image to Storage:", saveError.message);
    }

    res.type("image/png");
    res.set("Cache-Control", "public, max-age=86400"); // cache for 1 day
    return res.send(buffer);
  } catch (error) {
    console.error("Error generating combined QR image:", error);
    return res.status(500).send("Error generating QR code image");
  }
});

// Route: Login verification
app.post("/login", (req, res) => {
  const { passcode } = req.body || {};
  const requiredPasscode = process.env.STAFF_PASSCODE || "4268";

  if (passcode === requiredPasscode) {
    return res.status(200).json({ success: true, token: requiredPasscode });
  } else {
    return res.status(401).json({ success: false, error: "Invalid PIN code" });
  }
});

// Route: Guests list (Requires authentication)
app.get("/guests", verifyPasscode, async (req, res) => {
  try {
    const { eventId } = req.query;
    const snapshot = await db.collection("tickets").orderBy("guestName").get();
    const guests = [];
    snapshot.forEach((doc) => {
      const data = doc.data();
      if (eventId) {
        const ticketEventId = data.eventId || "boucle_payro";
        if (ticketEventId === eventId) {
          guests.push(data);
        }
      } else {
        guests.push(data);
      }
    });

    return res.status(200).json({ guests });
  } catch (error) {
    console.error("Error fetching guest list:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
});

// Route: Create guest manually (Requires authentication)
app.post("/guests", verifyPasscode, async (req, res) => {
  try {
    const { guestName, guestEmail, guestPhone, company, eventId, companionNamesRaw, numInvitados } = req.body || {};
    if (!guestName) {
      return res.status(400).json({ error: "Missing guest name" });
    }

    const ticketId = await createUniqueTicketId();
    const qrUrl = `https://us-central1-inhaus-brain-full-prod.cloudfunctions.net/api/qrcodes/${ticketId}.png`;

    // Parse companion names
    let companionNames = [];
    if (companionNamesRaw) {
      if (Array.isArray(companionNamesRaw)) {
        companionNames = companionNamesRaw;
      } else {
        const normalized = companionNamesRaw.replace(/\s+y\s+/gi, ", ");
        companionNames = normalized
          .split(/[,;\n\r]+/)
          .map(name => name.trim())
          .filter(name => name.length > 0);
      }
    }

    let finalCount = companionNames.length;
    const numGuestsVal = parseInt(numInvitados, 10) || 0;
    if (numGuestsVal > 1 && finalCount === 0) {
      finalCount = numGuestsVal - 1; // subtract main guest
    }

    const companionTickets = [];
    let contactId = null;
    const accessToken = process.env.GHL_ACCESS_TOKEN;
    const ticketIdKey = process.env.GHL_TICKET_ID_KEY || "boucl_ticket_id";
    const qrUrlKey = process.env.GHL_QR_URL_KEY || "boucl_qr_code_url";

    // Build temporary list of companion tickets to get IDs for GHL update
    for (let i = 0; i < finalCount; i++) {
      const compTicketId = await createUniqueTicketId();
      const compName = companionNames[i] || `${guestName} (Acompañante ${i + 1})`;
      companionTickets.push({
        id: compTicketId,
        guestName: compName,
        guestEmail: guestEmail || "",
        guestPhone: guestPhone || "",
        company: company || "",
        eventId: eventId || "boucle_payro",
        parentTicketId: ticketId,
        isCompanion: true,
        status: "issued",
        issuedAt: new Date().toISOString(),
        checkedInAt: null,
      });
    }

    if (accessToken) {
      try {
        const nameParts = guestName.trim().split(" ");
        const firstName = nameParts[0] || "Guest";
        const lastName = nameParts.slice(1).join(" ") || "";

        let ticketIdValue = ticketId;
        if (companionTickets.length > 0) {
          const ticketIds = [ticketId];
          companionTickets.forEach(comp => {
            ticketIds.push(comp.id);
          });
          ticketIdValue = ticketIds.join(", ");
        }

        const tags = ["manual-invite"];
        if ((eventId || "boucle_payro") === "the_gentleman_code") {
          tags.push("gent-code-invite");
        } else {
          tags.push("boucle-invite");
        }

        const ghlPayload = {
          firstName,
          lastName,
          name: guestName,
          email: guestEmail || undefined,
          phone: guestPhone || undefined,
          companyName: company || undefined,
          tags: tags,
          customFields: [
            { key: ticketIdKey, value: ticketIdValue },
            { key: qrUrlKey, value: qrUrl },
          ],
        };

        const ghlResponse = await axios.post("https://services.leadconnectorhq.com/contacts/", ghlPayload, {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            Version: "2023-02-21",
            "Content-Type": "application/json",
          },
        });

        contactId = ghlResponse.data?.contact?.id || null;
        console.log(`Successfully created manually added contact in GHL: ${contactId}`);
      } catch (ghlError) {
        console.error("Failed to create manual contact in GHL:", ghlError.response?.data || ghlError.message);
      }
    }

    const batch = db.batch();
    
    // Stage Main ticket
    const ticketData = {
      id: ticketId,
      guestName,
      guestEmail: guestEmail || "",
      guestPhone: guestPhone || "",
      company: company || "",
      eventId: eventId || "boucle_payro",
      ghlContactId: contactId,
      status: "issued",
      issuedAt: new Date().toISOString(),
      checkedInAt: null,
    };
    batch.set(db.collection("tickets").doc(ticketId), ticketData);

    // Stage Companion tickets
    companionTickets.forEach(comp => {
      // update with GHL contact ID if available
      comp.ghlContactId = contactId;
      batch.set(db.collection("tickets").doc(comp.id), comp);
    });

    await batch.commit();
    console.log(`Successfully committed ${companionTickets.length + 1} tickets manually.`);

    return res.status(200).json({ success: true, ticket: ticketData, companionTickets });
  } catch (error) {
    console.error("Error creating guest manually:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
});

// Route: Get all events (Requires authentication)
app.get("/events", verifyPasscode, async (req, res) => {
  try {
    const snapshot = await db.collection("events").orderBy("date", "desc").get();
    const events = [];
    snapshot.forEach((doc) => {
      events.push(doc.data());
    });
    // Ensure default boucle_payro event is present
    if (!events.some((e) => e.id === "boucle_payro")) {
      events.unshift({
        id: "boucle_payro",
        title: "Bouclé de Payró",
        type: "personal",
        date: "2026-07-20",
        status: "past",
      });
    }
    return res.status(200).json({ success: true, events });
  } catch (error) {
    console.error("Error fetching events:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
});

// Route: Create event (Requires authentication)
app.post("/events", verifyPasscode, async (req, res) => {
  try {
    const { title, type, date, status } = req.body || {};
    if (!title || !type) {
      return res.status(400).json({ error: "Missing title or type" });
    }
    const eventId = title.toLowerCase().replace(/[^a-z0-9]+/g, "_") + "_" + Date.now();
    const eventData = {
      id: eventId,
      title,
      type,
      date: date || new Date().toISOString().split("T")[0],
      status: status || "ongoing",
      createdAt: new Date().toISOString(),
    };
    await db.collection("events").doc(eventId).set(eventData);
    return res.status(200).json({ success: true, event: eventData });
  } catch (error) {
    console.error("Error creating event:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
});

// Route: Update guest details (Requires authentication)
app.put("/guests/:ticketId", verifyPasscode, async (req, res) => {
  try {
    const { ticketId } = req.params;
    const { guestName, guestEmail, guestPhone, company, status } = req.body || {};

    const ticketRef = db.collection("tickets").doc(ticketId);
    const ticketDoc = await ticketRef.get();

    if (!ticketDoc.exists) {
      return res.status(444).json({ error: "Ticket not found" });
    }

    const updates = {};
    if (guestName !== undefined) updates.guestName = guestName;
    if (guestEmail !== undefined) updates.guestEmail = guestEmail;
    if (guestPhone !== undefined) updates.guestPhone = guestPhone;
    if (company !== undefined) updates.company = company;
    if (status !== undefined) {
      updates.status = status;
      if (status === "checked_in") {
        updates.checkedInAt = new Date().toISOString();
      } else {
        updates.checkedInAt = null;
      }
    }

    await ticketRef.update(updates);
    const updatedDoc = await ticketRef.get();
    return res.status(200).json({ success: true, ticket: updatedDoc.data() });
  } catch (error) {
    console.error("Error updating guest:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
});

// Route: Delete guest (Requires authentication)
app.delete("/guests/:ticketId", verifyPasscode, async (req, res) => {
  try {
    const { ticketId } = req.params;
    const ticketRef = db.collection("tickets").doc(ticketId);
    const ticketDoc = await ticketRef.get();

    if (!ticketDoc.exists) {
      return res.status(444).json({ error: "Ticket not found" });
    }

    await ticketRef.delete();
    return res.status(200).json({ success: true, message: "Ticket deleted successfully" });
  } catch (error) {
    console.error("Error deleting guest:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
});

// Route: Ticket check-in (Requires authentication)
app.post("/checkIn", verifyPasscode, async (req, res) => {
  const { ticketId } = req.body || {};
  if (!ticketId) {
    return res.status(400).json({ error: "Missing ticket ID" });
  }

  try {
    const ticketRef = db.collection("tickets").doc(ticketId);

    const transactionResult = await db.runTransaction(async (transaction) => {
      const ticketDoc = await transaction.get(ticketRef);
      if (!ticketDoc.exists) {
        return {
          errorStatus: 444,
          data: {
            status: "NOT_FOUND",
            error: "Invalid ticket ID. Ticket does not exist.",
          }
        };
      }

      const ticket = ticketDoc.data();

      if (ticket.status === "checked_in") {
        return {
          errorStatus: 200,
          data: {
            status: "ALREADY_CHECKED_IN",
            message: "Guest is already checked in",
            checkedInAt: ticket.checkedInAt,
            guest: ticket,
          }
        };
      }

      const checkedInAt = new Date().toISOString();
      transaction.update(ticketRef, {
        status: "checked_in",
        checkedInAt,
      });

      return {
        success: true,
        ticket,
        checkedInAt
      };
    });

    if (!transactionResult.success) {
      return res.status(transactionResult.errorStatus).json(transactionResult.data);
    }

    const { ticket, checkedInAt } = transactionResult;
    const updatedTicket = { ...ticket, status: "checked_in", checkedInAt };

    // Update GHL custom field asynchronously (do not await, to keep response sub-100ms)
    const accessToken = process.env.GHL_ACCESS_TOKEN;
    const checkedInKey = process.env.GHL_CHECKED_IN_KEY || "boucle_checked_in";
    if (accessToken && ticket.ghlContactId) {
      const ghlUrl = `https://services.leadconnectorhq.com/contacts/${ticket.ghlContactId}`;
      const ghlPayload = {
        customFields: [{ key: checkedInKey, value: "Yes" }],
      };

      axios.put(ghlUrl, ghlPayload, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Version: "2023-02-21",
          "Content-Type": "application/json",
        },
      })
      .then(() => {
        console.log(`Updated GHL contact ${ticket.ghlContactId} checked-in status asynchronously`);
      })
      .catch((ghlError) => {
        console.error("Failed to update GHL checked-in status in background:", ghlError.response?.data || ghlError.message);
      });
    }

    return res.status(200).json({
      status: "SUCCESS",
      message: "Check-in successful",
      guest: updatedTicket,
    });
  } catch (error) {
    console.error("Error checking in ticket:", error);
    return res.status(500).json({ error: "Internal Server Error" });
  }
});

// Run as standard express server if started directly, or export as single Firebase Function
if (require.main === module) {
  const PORT = process.env.PORT || 5001;
  app.listen(PORT, () => {
    console.log(`Express server listening on port ${PORT}`);
  });
}

// Export single Cloud Function mapping all Express routes
exports.api = onRequest(app);
