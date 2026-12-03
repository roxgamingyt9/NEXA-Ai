require("dotenv").config();

const express = require("express");
const OpenAI = require("openai");
const path = require("node:path");

const app = express();
const port = Number(process.env.PORT) || 3000;
const aiProvider = process.env.AI_PROVIDER || (process.env.GROQ_API_KEY ? "groq" : "openai");
if (!["groq", "openai"].includes(aiProvider)) {
    throw new Error("AI_PROVIDER must be either groq or openai.");
}
const aiApiKey = aiProvider === "groq" ? process.env.GROQ_API_KEY : process.env.OPENAI_API_KEY;
const aiClient = aiApiKey
    ? new OpenAI({
        apiKey: aiApiKey,
        ...(aiProvider === "groq" ? { baseURL: "https://api.groq.com/openai/v1" } : {})
    })
    : null;
const chatModel = aiProvider === "groq"
    ? process.env.GROQ_MODEL || "llama-3.3-70b-versatile"
    : process.env.OPENAI_MODEL || "gpt-4o-mini";
const visionModel = aiProvider === "groq"
    ? process.env.GROQ_VISION_MODEL || "meta-llama/llama-4-scout-17b-16e-instruct"
    : process.env.OPENAI_MODEL || "gpt-4o-mini";

app.disable("x-powered-by");
app.use(express.json({ limit: "8mb" }));

app.get("/", (_request, response) => {
    response.sendFile(path.join(__dirname, "web2"), {
        headers: { "Content-Type": "text/html; charset=utf-8" }
    });
});

app.get("/features.js", (_request, response) => {
    response.sendFile(path.join(__dirname, "features.js"));
});

app.get("/api/health", (_request, response) => {
    response.json({ ok: true });
});

function requireAI(response) {
    if (!aiClient) {
        const keyName = aiProvider === "groq" ? "GROQ_API_KEY" : "OPENAI_API_KEY";
        response.status(503).json({ error: `AI is not configured. Add ${keyName} to your local .env file and restart the server.` });
        return false;
    }
    return true;
}

app.post("/api/chat", async (request, response) => {
    if (!requireAI(response)) return;
    const messages = request.body && request.body.messages;
    if (!Array.isArray(messages) || messages.length === 0 || messages.length > 20) {
        response.status(400).json({ error: "Send between 1 and 20 conversation messages." });
        return;
    }
    const safeMessages = [];
    for (const message of messages) {
        if (!message || !["user", "assistant"].includes(message.role) ||
            typeof message.content !== "string" || !message.content.trim() ||
            message.content.length > 12000) {
            response.status(400).json({ error: "A conversation message is invalid or too long." });
            return;
        }
        safeMessages.push({ role: message.role, content: message.content.trim() });
    }

    try {
        const result = await aiClient.chat.completions.create({
            model: chatModel,
            messages: [
                {
                    role: "system",
                    content: "You are NEXA, a helpful general-purpose AI assistant. Help with a broad range of topics including explanations, writing, brainstorming, learning, coding, and everyday questions. Do not claim you can answer literally everything or that you are always correct. If a request is unclear, ask a focused follow-up; if you are uncertain or lack current information, say so and do not invent facts, sources, citations, or real-time information. Keep answers relevant and adapt detail to the user's request. For health topics, provide general educational information, not a diagnosis or prescription; recommend a qualified clinician for personal medical decisions and emergency services for urgent symptoms. Do not invent medicine availability or pharmacy stock. For medicine identification, note package text can be wrong and advise checking the package with a pharmacist."
                },
                ...safeMessages
            ],
            max_tokens: 1400,
            temperature: 0.4
        });
        const answer = result.choices[0] && result.choices[0].message.content;
        if (!answer || !answer.trim()) throw new Error("The AI provider returned no answer.");
        response.json({ answer: answer.trim() });
    } catch (error) {
        console.error("AI chat provider request failed:", error.message);
        response.status(502).json({ error: "The AI provider could not answer right now. Please try again." });
    }
});

app.post("/api/medicine-scan", async (request, response) => {
    if (!requireAI(response)) return;
    const image = request.body && request.body.image;
    if (typeof image !== "string" ||
        !/^data:image\/(?:jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(image) ||
        image.length > 7 * 1024 * 1024) {
        response.status(400).json({ error: "Choose a JPEG, PNG, WebP, or GIF image no larger than 5 MB." });
        return;
    }

    try {
        const result = await aiClient.chat.completions.create({
            model: visionModel,
            messages: [
                {
                    role: "system",
                    content: "Read visible text from a medicine package image only. Never identify a loose tablet/capsule by appearance. Return valid JSON with exactly these string keys: candidate (the clearest medicine brand or generic name, or empty string if unclear) and visibleText (a short transcription of other clearly readable package text). Do not infer unreadable letters or provide medical advice."
                },
                {
                    role: "user",
                    content: [
                        { type: "text", text: "Transcribe the visible medicine package text. If the name is not clearly legible, return an empty candidate." },
                        { type: "image_url", image_url: { url: image, detail: "high" } }
                    ]
                }
            ],
            response_format: { type: "json_object" },
            max_tokens: 250,
            temperature: 0
        });
        const content = result.choices[0] && result.choices[0].message.content;
        const parsed = JSON.parse(content || "{}");
        const candidate = typeof parsed.candidate === "string" ? parsed.candidate.trim().slice(0, 100) : "";
        const visibleText = typeof parsed.visibleText === "string" ? parsed.visibleText.trim().slice(0, 500) : "";
        response.json({ candidate, visibleText });
    } catch (error) {
        console.error("Medicine package text scan failed:", error.message);
        response.status(502).json({ error: "The image could not be read right now. Please try another clear package photo." });
    }
});

function matchingLabelValue(value, confirmedName) {
    if (!Array.isArray(value)) return false;
    const normalized = confirmedName.trim().toLowerCase();
    return value.some(item => typeof item === "string" && item.trim().toLowerCase() === normalized);
}

app.post("/api/medicine-info", async (request, response) => {
    const name = request.body && request.body.name;
    if (typeof name !== "string" || !name.trim() || name.trim().length > 100) {
        response.status(400).json({ error: "Enter a medicine name up to 100 characters." });
        return;
    }
    const confirmedName = name.trim();
    const fields = ["openfda.brand_name", "openfda.generic_name"];
    try {
        for (const field of fields) {
            const query = `${field}:"${confirmedName.replace(/["\\]/g, "")}"`;
            const url = `https://api.fda.gov/drug/label.json?search=${encodeURIComponent(query)}&limit=5`;
            const result = await fetch(url, { signal: AbortSignal.timeout(10000) });
            if (result.status === 404) continue;
            if (!result.ok) throw new Error(`openFDA returned HTTP ${result.status}.`);
            const payload = await result.json();
            const entry = (payload.results || []).find(item =>
                matchingLabelValue(item.openfda && item.openfda.brand_name, confirmedName) ||
                matchingLabelValue(item.openfda && item.openfda.generic_name, confirmedName)
            );
            if (!entry) continue;

            const details = {};
            const labelFields = [
                ["Indications", "indications_and_usage"],
                ["Active ingredient", "active_ingredient"],
                ["Purpose", "purpose"],
                ["Directions on the label", "dosage_and_administration"],
                ["Warnings", "warnings"],
                ["Do not use / contraindications", "contraindications"]
            ];
            for (const [label, key] of labelFields) {
                const value = entry[key];
                if (Array.isArray(value) && value.length) {
                    details[label] = value.join("\n").slice(0, 1800);
                }
            }
            response.json({
                verified: true,
                labelName: (entry.openfda.brand_name || entry.openfda.generic_name || [confirmedName])[0],
                details,
                sourceUrl: url
            });
            return;
        }
        response.json({ verified: false });
    } catch (error) {
        console.error("openFDA medicine label lookup failed:", error.message);
        response.status(502).json({ error: "The FDA label service could not be reached. Please try again later." });
    }
});

function validCoordinate(value, minimum, maximum) {
    return typeof value === "number" && Number.isFinite(value) && value >= minimum && value <= maximum;
}

function distanceInKm(from, to) {
    const radians = degrees => degrees * Math.PI / 180;
    const latitudeDelta = radians(to.latitude - from.latitude);
    const longitudeDelta = radians(to.longitude - from.longitude);
    const haversine = Math.sin(latitudeDelta / 2) ** 2 +
        Math.cos(radians(from.latitude)) * Math.cos(radians(to.latitude)) *
        Math.sin(longitudeDelta / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine));
}

async function googleMapsRequest(url, options, apiKey) {
    const result = await fetch(url, {
        ...options,
        headers: { ...(options.headers || {}), "X-Goog-Api-Key": apiKey }
    });
    const payload = await result.json();
    if (!result.ok) {
        const description = payload.error && payload.error.message;
        throw new Error(description || `Google Maps API returned HTTP ${result.status}.`);
    }
    return payload;
}

app.post("/api/pharmacies", async (request, response) => {
    const apiKey = process.env.GOOGLE_MAPS_API_KEY;
    if (!apiKey) {
        response.status(503).json({ error: "Pharmacy search is not configured. Add GOOGLE_MAPS_API_KEY to .env and restart the server." });
        return;
    }
    const body = request.body || {};
    let center;
    if (validCoordinate(body.latitude, -90, 90) && validCoordinate(body.longitude, -180, 180)) {
        center = { latitude: body.latitude, longitude: body.longitude };
    } else if (typeof body.locality === "string" && body.locality.trim() && body.locality.length <= 120) {
        try {
            const geocodeUrl = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(body.locality.trim())}&key=${encodeURIComponent(apiKey)}`;
            const geocode = await googleMapsRequest(geocodeUrl, {}, apiKey);
            if (geocode.status === "ZERO_RESULTS" || !geocode.results || !geocode.results.length) {
                response.status(404).json({ error: "That locality or PIN code could not be found. Try a more specific search." });
                return;
            }
            if (geocode.status !== "OK") {
                throw new Error(geocode.error_message || `Geocoding returned ${geocode.status || "an unknown status"}.`);
            }
            const geocodedLocation = geocode.results[0].geometry.location;
            center = { latitude: geocodedLocation.lat, longitude: geocodedLocation.lng };
        } catch (error) {
            console.error("Pharmacy locality lookup failed:", error.message);
            response.status(502).json({ error: "Could not look up that locality. Check your Maps API setup and try again." });
            return;
        }
    } else {
        response.status(400).json({ error: "Share your location with the location button, or enter a locality or PIN code." });
        return;
    }

    try {
        const places = await googleMapsRequest(
            "https://places.googleapis.com/v1/places:searchNearby",
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "X-Goog-FieldMask": "places.displayName,places.formattedAddress,places.location,places.googleMapsUri,places.nationalPhoneNumber"
                },
                body: JSON.stringify({
                    includedTypes: ["pharmacy"],
                    maxResultCount: 10,
                    locationRestriction: {
                        circle: { center, radius: 5000 }
                    },
                    rankPreference: "DISTANCE"
                })
            },
            apiKey
        );
        const pharmacies = (places.places || []).map(place => ({
            name: place.displayName && place.displayName.text,
            address: place.formattedAddress,
            distanceKm: place.location ? distanceInKm(center, place.location) : null,
            phone: place.nationalPhoneNumber,
            mapsUrl: place.googleMapsUri
        }));
        response.json({ pharmacies });
    } catch (error) {
        console.error("Nearby pharmacy search failed:", error.message);
        response.status(502).json({ error: "The pharmacy search service could not be reached. Check the Places API setup and try again." });
    }
});

app.use((error, _request, response, _next) => {
    if (error instanceof SyntaxError && "body" in error) {
        response.status(400).json({ error: "Request body must contain valid JSON." });
        return;
    }
    if (error.type === "entity.too.large") {
        response.status(413).json({ error: "The request is too large. Choose a smaller image." });
        return;
    }
    console.error("Unhandled server error:", error.message);
    response.status(500).json({ error: "The server could not complete the request." });
});

if (require.main === module) {
    app.listen(port, () => {
        console.log(`NEXA is running at http://localhost:${port}`);
    });
}

module.exports = app;
