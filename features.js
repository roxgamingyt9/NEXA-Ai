(() => {
    const welcomeMessage = "Hi, I’m NEXA. Ask me about a topic, explore an idea, or get help with a task. I’ll do my best, and I’ll say when I’m uncertain.";
    const conversation = [];
    let recognition = null;
    let listening = false;
    let busy = false;
    let activeRequest = null;
    let lastErrorBubble = null;

    document.addEventListener("DOMContentLoaded", () => {
        const input = document.getElementById("userInput");
        const sendButton = document.querySelector(".send-button");
        const micButton = document.getElementById("microphoneButton");
        const cameraButton = document.getElementById("cameraButton");
        const imageInput = document.getElementById("medicineImageInput");
        const status = document.getElementById("toolStatus");
        const messages = document.getElementById("chatMessages");
        if (!input || !sendButton || !micButton || !cameraButton || !imageInput || !status || !messages) {
            throw new Error("Chat input controls could not be initialized.");
        }

        document.querySelector(".quick-chips")?.remove();
        document.querySelector(".question-browser")?.remove();
        document.querySelector(".question-browser-toggle")?.remove();
        document.querySelector(".games-toggle")?.remove();
        document.getElementById("gameOverlay")?.remove();
        document.getElementById("chatbot-response-rules")?.remove();
        delete window.generateBotResponse;

        function setStatus(message) {
            status.textContent = message;
        }

        function createBubble(text, className = "bot-message") {
            const bubble = document.createElement("div");
            bubble.className = `message ${className}`;
            bubble.textContent = text;
            messages.appendChild(bubble);
            messages.scrollTop = messages.scrollHeight;
            return bubble;
        }

        function addRetryBubble(error) {
            const bubble = createBubble(`I couldn't get a response. ${error}`, "bot-message message-error");
            const retry = document.createElement("button");
            retry.type = "button";
            retry.className = "message-retry";
            retry.textContent = "Retry";
            retry.setAttribute("aria-label", "Retry the last message");
            retry.addEventListener("click", () => requestAnswer(true));
            bubble.appendChild(retry);
            lastErrorBubble = bubble;
        }

        function setBusy(value) {
            busy = value;
            sendButton.disabled = value;
            micButton.disabled = value;
            cameraButton.disabled = value;
        }

        async function requestAnswer(isRetry = false) {
            if (busy) return;
            if (isRetry && lastErrorBubble) {
                lastErrorBubble.remove();
                lastErrorBubble = null;
            }
            setBusy(true);
            setStatus("Getting an AI response...");
            document.getElementById("typingIndicator").style.display = "block";
            const requestController = new AbortController();
            activeRequest = requestController;
            let requestTimedOut = false;
            const timeoutId = window.setTimeout(() => {
                requestTimedOut = true;
                requestController.abort();
            }, 60000);
            try {
                const response = await fetch("/api/chat", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ messages: conversation.slice(-20) }),
                    signal: requestController.signal
                });
                const data = await response.json();
                if (!response.ok) throw new Error(data.error || "The AI service is unavailable.");
                if (typeof data.answer !== "string" || !data.answer.trim()) {
                    throw new Error("The AI service returned an empty response.");
                }
                conversation.push({ role: "assistant", content: data.answer });
                createBubble(data.answer);
                lastErrorBubble = null;
            } catch (error) {
                if (error.name === "AbortError" && !requestTimedOut) return;
                console.error("AI chat request failed.", error);
                addRetryBubble(requestTimedOut
                    ? "The request took too long. Check your connection and try again."
                    : error.message || "Please check your connection and try again.");
            } finally {
                window.clearTimeout(timeoutId);
                if (activeRequest === requestController) {
                    document.getElementById("typingIndicator").style.display = "none";
                    activeRequest = null;
                    setBusy(false);
                    setStatus("");
                }
            }
        }

        function extractMedicineName(question) {
            const match = question.match(/(?:buy|get|find)\s+(?:me\s+)?(?:the\s+)?(.+?)(?:\s+(?:near|around|in|at)\b.*)?[?.!]*$/i);
            return match ? match[1].trim() : "";
        }

        function isPharmacyRequest(question) {
            return /\b(?:where\s+(?:can|could|do)\s+i\s+(?:buy|get|find)|(?:pharmacy|pharmacies|chemist|drugstore)\s+near|where.*(?:medicine|medication|drug).*(?:buy|available|pharmacy)|(?:buy|get).*(?:medicine|medication|drug).*(?:near|pharmacy))\b/i.test(question);
        }

        function appendPharmacyPrompt(question) {
            const bubble = createBubble("I can search for nearby pharmacies. Enter a locality or PIN code, or choose “Use my location” to share your device location for this search only.");
            conversation.push({
                role: "assistant",
                content: "I asked the user to enter a locality/PIN code or explicitly choose to share their location for a pharmacy search."
            });
            const form = document.createElement("form");
            form.className = "pharmacy-search-form";
            const medicine = document.createElement("input");
            medicine.type = "text";
            medicine.autocomplete = "off";
            medicine.setAttribute("aria-label", "Medicine name (optional)");
            medicine.placeholder = "Medicine name (optional)";
            medicine.value = extractMedicineName(question);
            const locality = document.createElement("input");
            locality.type = "text";
            locality.autocomplete = "postal-code";
            locality.setAttribute("aria-label", "Locality or PIN code");
            locality.placeholder = "Locality or PIN code";
            const searchButton = document.createElement("button");
            searchButton.type = "submit";
            searchButton.textContent = "Search this locality";
            const locationButton = document.createElement("button");
            locationButton.type = "button";
            locationButton.textContent = "Use my location";
            const results = document.createElement("div");
            results.className = "pharmacy-results";
            results.setAttribute("aria-live", "polite");
            form.append(medicine, locality, searchButton, locationButton);
            bubble.append(form, results);

            async function search(searchLocation) {
                searchButton.disabled = true;
                locationButton.disabled = true;
                results.textContent = "Searching for pharmacies...";
                try {
                    const response = await fetch("/api/pharmacies", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify(searchLocation)
                    });
                    const data = await response.json();
                    if (!response.ok) throw new Error(data.error || "Pharmacy search failed.");
                    renderPharmacies(results, data.pharmacies);
                } catch (error) {
                    results.textContent = error.message || "Pharmacy search failed. Try another locality.";
                } finally {
                    searchButton.disabled = false;
                    locationButton.disabled = false;
                }
            }

            form.addEventListener("submit", event => {
                event.preventDefault();
                if (!locality.value.trim()) {
                    locality.setCustomValidity("Enter a locality or PIN code, or choose Use my location.");
                    locality.reportValidity();
                    locality.setCustomValidity("");
                    locality.focus();
                    return;
                }
                search({ locality: locality.value.trim(), medicine: medicine.value.trim() });
            });
            locationButton.addEventListener("click", () => {
                if (!navigator.geolocation) {
                    results.textContent = "This browser does not support location access. Enter a locality or PIN code instead.";
                    return;
                }
                locationButton.disabled = true;
                results.textContent = "Waiting for location permission...";
                navigator.geolocation.getCurrentPosition(
                    position => search({
                        latitude: position.coords.latitude,
                        longitude: position.coords.longitude,
                        medicine: medicine.value.trim()
                    }),
                    error => {
                        locationButton.disabled = false;
                        results.textContent = error.code === 1
                            ? "Location permission was denied. Enter a locality or PIN code instead."
                            : "Could not read your location. Enter a locality or PIN code instead.";
                    },
                    { enableHighAccuracy: false, timeout: 10000, maximumAge: 60000 }
                );
            });
        }

        function renderPharmacies(container, pharmacies) {
            container.replaceChildren();
            if (!Array.isArray(pharmacies) || pharmacies.length === 0) {
                container.textContent = "No nearby pharmacies were returned. Try a broader locality or PIN code.";
                return;
            }
            for (const pharmacy of pharmacies) {
                const card = document.createElement("article");
                card.className = "pharmacy-card";
                const name = document.createElement("strong");
                name.textContent = pharmacy.name || "Pharmacy";
                const address = document.createElement("span");
                address.textContent = pharmacy.address || "Address not provided";
                const distance = document.createElement("span");
                distance.textContent = Number.isFinite(pharmacy.distanceKm)
                    ? `${pharmacy.distanceKm.toFixed(1)} km away`
                    : "Distance not available";
                const availability = document.createElement("span");
                availability.textContent = "Availability not verified — contact the pharmacy.";
                card.append(name, address, distance, availability);
                if (pharmacy.phone) {
                    const phone = document.createElement("a");
                    phone.href = `tel:${pharmacy.phone.replace(/[^\d+]/g, "")}`;
                    phone.textContent = `Call ${pharmacy.phone}`;
                    card.appendChild(phone);
                }
                if (pharmacy.mapsUrl) {
                    const directions = document.createElement("a");
                    directions.href = pharmacy.mapsUrl;
                    directions.target = "_blank";
                    directions.rel = "noopener noreferrer";
                    directions.textContent = "Directions";
                    card.appendChild(directions);
                }
                container.appendChild(card);
            }
        }

        async function readImageAsDataUrl(file) {
            return new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onerror = () => reject(new Error("The selected image could not be read."));
                reader.onload = () => resolve(reader.result);
                reader.readAsDataURL(file);
            });
        }

        async function scanMedicine(file) {
            if (!file) return;
            if (!file.type.startsWith("image/")) {
                setStatus("Choose an image file to scan.");
                imageInput.value = "";
                return;
            }
            if (file.size > 5 * 1024 * 1024) {
                setStatus("The image must be 5 MB or smaller.");
                imageInput.value = "";
                return;
            }
            setStatus("Sending the package image to the configured AI provider to read visible text...");
            cameraButton.disabled = true;
            try {
                const image = await readImageAsDataUrl(file);
                const response = await fetch("/api/medicine-scan", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ image })
                });
                const data = await response.json();
                if (!response.ok) throw new Error(data.error || "The package could not be scanned.");
                if (!data.candidate) {
                    createBubble("I couldn't clearly identify a medicine name from the visible package text. Please retake a clearer package photo or check the label manually. Do not identify a tablet or capsule by appearance alone.");
                    setStatus("");
                    return;
                }
                showMedicineConfirmation(data);
                setStatus("");
            } catch (error) {
                setStatus(error.message || "The package scan failed. Please try again.");
            } finally {
                imageInput.value = "";
                cameraButton.disabled = false;
            }
        }

        function showMedicineConfirmation(scan) {
            const bubble = createBubble(`Possible package text: ${scan.candidate}. Please compare this with the medicine package and confirm or edit the name before looking up any information.`);
            const note = document.createElement("p");
            note.className = "medical-safety-note";
            note.textContent = `Visible text read: ${scan.visibleText || "No other text could be read."} The photo was processed by the configured AI provider. Package OCR can be wrong. Check the original package; this tool cannot identify loose tablets or capsules safely.`;
            const form = document.createElement("form");
            form.className = "message-action";
            const nameInput = document.createElement("input");
            nameInput.type = "text";
            nameInput.required = true;
            nameInput.maxLength = 100;
            nameInput.value = scan.candidate;
            nameInput.setAttribute("aria-label", "Confirm or edit medicine name");
            const confirm = document.createElement("button");
            confirm.type = "submit";
            confirm.textContent = "Confirm name and check FDA label";
            form.append(nameInput, confirm);
            bubble.append(note, form);
            form.addEventListener("submit", event => {
                event.preventDefault();
                lookupMedicine(nameInput.value.trim(), form, bubble);
            });
        }

        async function lookupMedicine(name, form, bubble) {
            if (!name) return;
            const button = form.querySelector("button");
            button.disabled = true;
            button.textContent = "Checking FDA label...";
            try {
                const response = await fetch("/api/medicine-info", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ name })
                });
                const data = await response.json();
                if (!response.ok) throw new Error(data.error || "The medicine lookup failed.");
                const details = document.createElement("div");
                details.className = "message-action";
                if (!data.verified) {
                    details.textContent = `I couldn't verify a matching medicine label for “${name}” in the US FDA label database. I won't guess its uses or instructions. Check the package and ask a pharmacist or clinician.`;
                } else {
                    const heading = document.createElement("strong");
                    heading.textContent = data.labelName || name;
                    details.appendChild(heading);
                    for (const [label, value] of Object.entries(data.details || {})) {
                        if (!value) continue;
                        const section = document.createElement("p");
                        const title = document.createElement("strong");
                        title.textContent = `${label}: `;
                        section.append(title, document.createTextNode(value));
                        details.appendChild(section);
                    }
                    const source = document.createElement("a");
                    source.href = data.sourceUrl;
                    source.target = "_blank";
                    source.rel = "noopener noreferrer";
                    source.textContent = "Source: US FDA drug labeling (openFDA)";
                    details.appendChild(source);
                }
                const notice = document.createElement("p");
                notice.className = "medical-safety-note";
                notice.textContent = "Medical safety: package OCR can be incorrect. Check the original package and consult a pharmacist or clinician. Do not take a medicine based only on its appearance or this summary.";
                details.appendChild(notice);
                bubble.appendChild(details);
                form.remove();
            } catch (error) {
                const message = document.createElement("p");
                message.className = "medical-safety-note";
                message.textContent = error.message || "Could not look up the FDA label. Please try again.";
                form.appendChild(message);
                button.disabled = false;
                button.textContent = "Retry FDA label lookup";
            }
        }

        function setListening(value) {
            listening = value;
            micButton.setAttribute("aria-pressed", String(value));
            micButton.textContent = value ? "■" : "🎙";
            micButton.title = value ? "Stop listening" : "Use microphone";
            micButton.setAttribute("aria-label", value ? "Stop listening" : "Use microphone");
            if (!value && recognition) recognition = null;
        }

        function startSpeechRecognition() {
            const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
            if (!SpeechRecognition) {
                setStatus("Speech recognition is not supported in this browser. You can type your message instead.");
                return;
            }
            try {
                recognition = new SpeechRecognition();
                recognition.lang = navigator.language || "en-US";
                recognition.interimResults = true;
                recognition.continuous = false;
                recognition.onstart = () => {
                    setListening(true);
                    setStatus("Listening… Speak now. Your message will not be sent automatically.");
                };
                recognition.onresult = event => {
                    const transcript = Array.from(event.results)
                        .map(result => result[0].transcript)
                        .join("");
                    input.value = transcript;
                    input.focus();
                };
                recognition.onerror = event => {
                    const messagesByError = {
                        "not-allowed": "Microphone permission denied. Allow microphone access in browser settings, then try again.",
                        "service-not-allowed": "Speech recognition is blocked by browser settings.",
                        "audio-capture": "No microphone was found. Check your microphone and try again.",
                        "no-speech": "No speech was detected. Select the microphone to try again.",
                        "network": "Speech recognition needs a network connection. You can type your message instead."
                    };
                    setStatus(messagesByError[event.error] || `Speech recognition stopped (${event.error}). You can type your message instead.`);
                    setListening(false);
                };
                recognition.onend = () => {
                    if (listening) {
                        setListening(false);
                        setStatus("Listening stopped. Review or edit the text before sending.");
                    }
                };
                recognition.start();
            } catch (error) {
                setListening(false);
                setStatus(error.message || "Could not start speech recognition. You can type your message instead.");
            }
        }

        window.sendMessage = function() {
            if (busy) return;
            const question = input.value.trim();
            if (!question) return;
            if (lastErrorBubble) {
                lastErrorBubble.remove();
                lastErrorBubble = null;
            }
            createBubble(question, "user-message");
            input.value = "";
            conversation.push({ role: "user", content: question });
            if (isPharmacyRequest(question)) {
                appendPharmacyPrompt(question);
                return;
            }
            requestAnswer();
        };
        window.sendPreset = question => {
            input.value = question;
            window.sendMessage();
        };
        window.handleKeyPress = event => {
            if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                window.sendMessage();
            }
        };
        window.resetChat = function() {
            if (activeRequest) activeRequest.abort();
            activeRequest = null;
            if (recognition) recognition.stop();
            conversation.length = 0;
            lastErrorBubble = null;
            messages.replaceChildren();
            createBubble(welcomeMessage);
            document.getElementById("typingIndicator").style.display = "none";
            input.value = "";
            imageInput.value = "";
            setListening(false);
            setBusy(false);
            setStatus("");
        };

        micButton.addEventListener("click", () => {
            if (listening && recognition) {
                recognition.stop();
                setListening(false);
                setStatus("Listening stopped. Review or edit the text before sending.");
            } else {
                startSpeechRecognition();
            }
        });
        cameraButton.addEventListener("click", () => imageInput.click());
        imageInput.addEventListener("change", () => scanMedicine(imageInput.files[0]));
    });
})();
