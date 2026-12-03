# NEXA — AI Assistant

The existing chat page is served by a small Node.js backend. The backend keeps provider keys out of browser code and provides general-purpose chat, medicine-package text recognition, FDA-label lookup, and nearby pharmacy endpoints.

## Requirements

- Node.js 18.18 or newer and npm.
- A Groq API key (default) or OpenAI API key for AI chat and package-text recognition.
- Optional: a Google Maps Platform API key with Geocoding API and Places API (New) enabled, and billing configured, for pharmacy search.
- The medicine label lookup uses the public US FDA openFDA API and does not require a key.
- Chat messages and medicine-package photos are sent to the configured AI provider for processing; this app does not save them to a database.
- NEXA is configured for broad general-purpose responses, but it can make mistakes and cannot guarantee an answer to every request.

## Configure and run in VS Code (Windows)

1. Open this project folder in VS Code.
2. In the VS Code terminal, install dependencies:

   ```powershell
   npm install
   ```

3. Create a local `.env` file from the example:

   ```powershell
   Copy-Item .env.example .env
   ```

4. Open `.env` and replace `your_new_groq_api_key_here` with a newly generated Groq API key. The key previously pasted into chat should be revoked and not reused. To use OpenAI instead, set `AI_PROVIDER=openai` and configure `OPENAI_API_KEY`. To enable pharmacy search, also replace `your_google_maps_api_key_here` with your Google Maps Platform key. Never put keys in `web2` or `features.js`.
5. Start the website:

   ```powershell
   npm start
   ```

6. Open [http://localhost:3000](http://localhost:3000) in a browser. Keep the terminal running while you use the site.

If you already have Node.js and PowerShell installed, these are the exact commands from the project directory:

```powershell
npm install
Copy-Item .env.example .env
code .env
npm start
```

`code .env` opens the configuration file in VS Code; save it before running `npm start`.

## Test the features

- **Microphone:** click the microphone, grant permission if prompted, speak, then review/edit the recognized text and click Send yourself. Click the square Stop control to stop listening.
- **Camera/OCR:** click the camera button, take or select a clear photo of a medicine package, check the suggested name, edit it if needed, and confirm before the app checks the FDA label. Loose tablets/capsules are not identified.
- **AI chat:** ask a question and then ask a follow-up to check conversation context. Temporarily remove or invalidate the configured provider key to see the configuration/error state; provider failures show a Retry button.
- **Pharmacies:** ask where to buy a medicine, then enter a locality/PIN code or explicitly click **Use my location** and grant browser permission. Results use Google Places; stock is never reported as verified.
- **FDA label:** after confirming a medicine name from a package scan, compare the displayed excerpts and source with the original package. A no-match result is intentionally not filled in with guesses.

## Notes and limitations

- Microphone speech recognition availability and quality vary by browser, language, and network. Some browsers do not support the Web Speech API.
- Camera, microphone, and geolocation access generally require HTTPS or `localhost`; opening the file directly as `file://` will not provide the backend or these secure-context features.
- Google Places results require a configured API key and may incur charges. Google Maps does not confirm pharmacy inventory; contact the pharmacy for availability.
- openFDA is a US drug-label information source, so labels may not match products sold in other countries. It does not replace the medicine's own package or a pharmacist/clinician.
- AI output can be incorrect and is not medical diagnosis or treatment advice.
- Groq model availability can change; if the default model is no longer available for your account, set `GROQ_MODEL` and `GROQ_VISION_MODEL` to currently supported models in `.env`.
