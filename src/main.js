import QRCode from "qrcode";
import { createWorker } from "tesseract.js";
import "./style.css";

const app = document.querySelector("#app");
const currency = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  maximumFractionDigits: 2,
});
const storageKey = "saunf:current-bill:v1";

const sampleItems = [
  { id: crypto.randomUUID(), name: "Paneer tikka", price: 420 },
  { id: crypto.randomUUID(), name: "Paneer lababdar", price: 360 },
  { id: crypto.randomUUID(), name: "Veg biryani", price: 320 },
  { id: crypto.randomUUID(), name: "Butter naan (1)", price: 55 },
  { id: crypto.randomUUID(), name: "Butter naan (2)", price: 55 },
  { id: crypto.randomUUID(), name: "Mango cooler (1)", price: 120 },
  { id: crypto.randomUUID(), name: "Mango cooler (2)", price: 120 },
  { id: crypto.randomUUID(), name: "Mango cooler (3)", price: 120 },
  { id: crypto.randomUUID(), name: "Water", price: 40 },
  { id: crypto.randomUUID(), name: "Salad", price: 90 },
];

const state = {
  step: "setup",
  payerName: "",
  upiId: "",
  receiptName: "",
  receiptPhotoUrl: "",
  ocrBusy: false,
  ocrReady: false,
  ocrMessage: "",
  ocrError: "",
  items: [],
  taxRate: 5,
  expectedTotal: "",
  people: [],
  currentName: "",
  currentClaims: [],
  editingPersonId: null,
  claimPhase: "pass",
  returnToClaimFromEdit: false,
  resolutions: {},
};

function persistState() {
  const savedState = {
    step: state.step,
    payerName: state.payerName,
    upiId: state.upiId,
    receiptName: state.receiptName,
    items: state.items,
    taxRate: state.taxRate,
    expectedTotal: state.expectedTotal,
    people: state.people,
    currentName: state.currentName,
    currentClaims: state.currentClaims,
    editingPersonId: state.editingPersonId,
    claimPhase: state.claimPhase,
    returnToClaimFromEdit: state.returnToClaimFromEdit,
    resolutions: state.resolutions,
  };
  try {
    localStorage.setItem(storageKey, JSON.stringify(savedState));
  } catch (error) {
    console.error("Could not save bill state", error);
  }
}

function restoreState() {
  let rawState;
  try {
    rawState = localStorage.getItem(storageKey);
  } catch (error) {
    console.error("Could not access saved bill state", error);
    return;
  }
  if (!rawState) return;

  let savedState;
  try {
    savedState = JSON.parse(rawState);
  } catch (error) {
    if (error instanceof SyntaxError) {
      localStorage.removeItem(storageKey);
      return;
    }
    throw error;
  }

  const validSteps = ["setup", "review", "claim", "resolve", "split"];
  if (
    !savedState ||
    typeof savedState !== "object" ||
    !validSteps.includes(savedState.step) ||
    !Array.isArray(savedState.items) ||
    !Array.isArray(savedState.people) ||
    !Array.isArray(savedState.currentClaims) ||
    !savedState.resolutions ||
    typeof savedState.resolutions !== "object" ||
    Array.isArray(savedState.resolutions)
  ) {
    localStorage.removeItem(storageKey);
    return;
  }
  Object.assign(state, savedState);
  state.ocrReady = state.step === "setup" && state.items.length > 0;
  state.ocrMessage = state.ocrReady ? `${state.items.length} items ready to review.` : "";
  state.ocrBusy = false;
  state.receiptPhotoUrl = "";
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => {
    const entities = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return entities[character];
  });
}

function formatMoney(amountInRupees) {
  return currency.format(amountInRupees);
}

function formatCents(amountInPaise) {
  return formatMoney(amountInPaise / 100);
}

function rupeesToPaise(value) {
  return Math.round(Number(value) * 100);
}

function billSubtotal() {
  return state.items.reduce((sum, item) => sum + Number(item.price || 0), 0);
}

function billTotal() {
  const subtotal = billSubtotal();
  return Math.round(subtotal * (1 + state.taxRate / 100) * 100) / 100;
}

function parseReceiptText(text) {
  const parsed = {
    items: [],
    total: "",
    taxAmount: 0,
    taxRate: "",
  };
  const numberPattern = /(?:₹|Rs\.?\s*)?(\d{1,3}(?:,\d{2,3})*(?:\.\d{1,2})|\d+(?:\.\d{1,2})?)/gi;
  const lines = text
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.replace(/[|]/g, " ").replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const mergedLines = [];
  let mergePendingName = "";
  for (const line of lines) {
    const hasAmount = /\d+(?:[.,]\d{1,2})?\s*$/.test(line);
    const hasNumericColumns = (line.match(/\b\d+(?:[.,]\d{1,2})?\b/g) || []).length >= 2;
    const looksLikeNameOnly = !hasAmount && line.length >= 3 &&
      /[a-z]/i.test(line) &&
      !/(grand|total|subtotal|cgst|sgst|igst|gst|tax|service|round|paid|cash|discount|table|date|time|bill|cashier|person|feedback|thank)/i.test(line);

    if (hasAmount && (hasNumericColumns || /\d+\s+\d+(?:[.,]\d{1,2})/.test(line))) {
      mergedLines.push(mergePendingName ? `${mergePendingName} ${line}` : line);
      mergePendingName = "";
    } else if (looksLikeNameOnly) {
      if (mergePendingName) mergePendingName += ` ${line}`;
      else mergePendingName = line;
    } else {
      if (mergePendingName) mergedLines.push(mergePendingName);
      mergedLines.push(line);
      mergePendingName = "";
    }
  }
  if (mergePendingName) mergedLines.push(mergePendingName);
  const workLines = mergedLines.length ? mergedLines : lines;
  for (const summaryLine of workLines) {
    const percentMatch = summaryLine.match(/(\d+(?:\.\d+)?)\s*%/);
    const summaryNumbers = [...summaryLine.matchAll(numberPattern)]
      .map((match) => ({ text: match[1], value: Number(match[1].replace(/,/g, "")) }))
      .filter((match) => Number.isFinite(match.value) && match.value > 0);
    const summaryAmount = summaryNumbers[summaryNumbers.length - 1]?.value || 0;
    if (/grand\s*(?:total|tatal)|net\s*(?:total|amount|payable)|amount\s*(?:due|payable)|bill\s*total/i.test(summaryLine)) {
      if (summaryAmount) parsed.total = String(summaryAmount);
    }
    if (/sub\s*total|subtotal/i.test(summaryLine) && !parsed.total && summaryAmount) {
      parsed.total = String(summaryAmount);
    }
    if (/total\s*qty/i.test(summaryLine) && summaryNumbers.length) {
      const plausibleTotal = summaryNumbers
        .map((match) => match.value)
        .filter((value) => value >= 100)
        .sort((left, right) => right - left)[0];
      if (plausibleTotal && !parsed.total) parsed.total = String(plausibleTotal);
    }
    if (/\b(?:cgst|sgst|igst|gst|tax|vat)\b|(?:ces|coa|gst|sgst|cgst|tax)\s*@.*%/i.test(summaryLine)) {
      parsed.taxAmount += summaryAmount;
      if (percentMatch) parsed.taxRate = percentMatch[1];
    }
    if (percentMatch && summaryAmount > 0 && summaryAmount < 1000 &&
        /(?:[a-z]{2,}[ta][ars]|cgst|sgst|gst|tax)/i.test(summaryLine)) {
      parsed.taxAmount += summaryAmount;
      if (!parsed.taxRate) parsed.taxRate = percentMatch[1];
    }
  }
  const tableHeaderIndex = workLines.findIndex((line) => /\b(?:item|no\.?\s*item)\b/i.test(line) && /\b(?:qty|quantity)\b/i.test(line));
  const tableSummaryIndex = workLines.findIndex((line, lineIndex) =>
    lineIndex >= Math.max(0, tableHeaderIndex) &&
    /grand\s*(?:total|tatal)|sub\s*total|subtotal|total\s*qty|^cgst|^sgst|^igst|^gst|^tax\b/i.test(line),
  );
  const firstLine = tableHeaderIndex >= 0 ? tableHeaderIndex + 1 : 0;
  const lastLine = tableSummaryIndex >= firstLine ? tableSummaryIndex : lines.length;
  const tableLines = workLines.slice(firstLine, lastLine);
  const ignoredLabel = /\b(?:grand\s*(?:total|tatal)|round\s*off|sub\s*total|subtotal|total\s*qty|qty\s*:|bill\s*no|invoice|cashier|dine\s*in|table|date|time|phone|address|thank\s*you|feedback|discount|paid|change|balance|server|persons?|customer|gstin|fssai|item\s*no|no\.?\s*item|price\s*amount|sector|hsd|market|bod|bill\s*sector|kolkata|be[hn]ne|b11)\b/i;
  let pendingName = "";

  for (const rawLine of tableLines) {
    const line = rawLine.replace(/[^a-zA-Z0-9.,₹%()×x/ -]/g, "").replace(/\s+/g, " ").trim();
    if (!line) continue;
    const normalized = line.toLowerCase();
    const numbers = [...line.matchAll(numberPattern)]
      .map((match) => ({ text: match[1], value: Number(match[1].replace(/,/g, "")) }))
      .filter((match) => Number.isFinite(match.value) && match.value > 0);
    const percentMatch = line.match(/(\d+(?:\.\d+)?)\s*%/);

    if (/\b(?:cgst|sgst|igst|gst|tax|vat|t[ax]{2})\b/i.test(normalized) ||
        (percentMatch && /(?:ces|coa|gst|sgst|cgst|tax)/i.test(normalized))) {
      const amount = numbers[numbers.length - 1]?.value || 0;
      parsed.taxAmount += amount;
      if (percentMatch) parsed.taxRate = percentMatch[1];
      pendingName = "";
      continue;
    }
    if (/grand\s*total|net\s*(?:total|amount|payable)|amount\s*(?:due|payable)|bill\s*total/i.test(normalized) ||
        /\bsub\s*total\b/i.test(normalized)) {
      const amount = numbers[numbers.length - 1]?.value;
      if (amount) parsed.total = String(amount);
      pendingName = "";
      continue;
    }
    if (ignoredLabel.test(normalized)) {
      pendingName = "";
      continue;
    }

    const indexedThreeColumns = line.match(/^(\d{1,2})\s*[.)-]?\s*(.*?)\s+(\d{1,2}|10)\s+(\d[\d,.]*)\s+(\d[\d,.]*)\s*$/);
    if (indexedThreeColumns) {
      const detectedQuantity = Math.max(1, Number(indexedThreeColumns[3]));
      const quantity = detectedQuantity <= 10 ? detectedQuantity : 1;
      const amount = Number(indexedThreeColumns[5].replace(/,/g, ""));
      let name = indexedThreeColumns[2].replace(/\s+\d{1,2}\s*$/, "").trim();
      if (pendingName) {
        if (/^\(.*\)$/.test(name) || name.length < 3) {
          name = `${pendingName} ${name}`.trim();
        }
      }
      if (name && Number.isFinite(amount) && amount > 0) {
        const unitPrice = amount / quantity;
        for (let copy = 1; copy <= quantity; copy += 1) {
          parsed.items.push({
            id: crypto.randomUUID(),
            name: quantity > 1 ? `${name} (${copy})` : name,
            price: Number(unitPrice.toFixed(2)),
          });
        }
      }
      pendingName = "";
      continue;
    }

    const threeColumns = line.match(/^(.*?)\s+(\d{1,2}|10)\s+(\d[\d,.]*)\s+(\d[\d,.]*)\s*$/);
    if (threeColumns) {
      const detectedQuantity = Math.max(1, Number(threeColumns[2]));
      const quantity = detectedQuantity <= 10 ? detectedQuantity : 1;
      const amount = Number(threeColumns[4].replace(/,/g, ""));
      let name = threeColumns[1].replace(/^\d+\s*[.)-]?\s*/, "").trim();
      if (pendingName) {
        if (/^\(.*\)$/.test(name) || name.length < 3) {
          name = `${pendingName} ${name}`.trim();
        }
      }
      if (name && Number.isFinite(amount) && amount > 0) {
        const unitPrice = amount / quantity;
        for (let copy = 1; copy <= quantity; copy += 1) {
          parsed.items.push({
            id: crypto.randomUUID(),
            name: quantity > 1 ? `${name} (${copy})` : name,
            price: Number(unitPrice.toFixed(2)),
          });
        }
      }
      pendingName = "";
      continue;
    }

    const quantityAndAmount = line.match(/^(.*?)\s+[x×]?\s*(\d{1,3})\s+(\d[\d,.]*)\s*$/i);
    if (quantityAndAmount) {
      const quantity = Math.max(1, Number(quantityAndAmount[2]));
      const amount = Number(quantityAndAmount[3].replace(/,/g, ""));
      let name = quantityAndAmount[1].replace(/^\d+\s*[.)-]?\s*/, "").trim();
      if (pendingName && name.length < 3) name = pendingName;
      if (name && Number.isFinite(amount) && amount > 0) {
        const unitPrice = quantity > 1 ? amount / quantity : amount;
        for (let copy = 1; copy <= quantity; copy += 1) {
          parsed.items.push({
            id: crypto.randomUUID(),
            name: quantity > 1 ? `${name} (${copy})` : name,
            price: Number(unitPrice.toFixed(2)),
          });
        }
      }
      pendingName = "";
      continue;
    }

    if (!numbers.length) {
      const nameCandidate = line.replace(/^\d+\s*[.)-]?\s*/, "").trim();
      if (nameCandidate.length >= 3 && /[a-z]/i.test(nameCandidate)) pendingName = nameCandidate;
      continue;
    }

    const amount = numbers[numbers.length - 1].value;
    let name = line.slice(0, line.lastIndexOf(numbers[numbers.length - 1].text)).trim();
    name = name
      .replace(/^\d+\s*[.)-]?\s*/, "")
      .replace(/\s+\d{1,3}(?:[.,]\d{1,2})?\s*$/, "")
      .trim();
    if (pendingName && name.length < 3) name = pendingName;
    if (name.length >= 3 && /[a-z]/i.test(name) && !ignoredLabel.test(name)) {
      parsed.items.push({
        id: crypto.randomUUID(),
        name,
        price: amount,
      });
    }
    pendingName = "";
  }

  return parsed;
}

function updateOcrProgress(message) {
  const status = document.querySelector("#photo-status");
  const progress = document.querySelector("#ocr-progress");
  if (!status || !progress) return;

  const statusLabels = {
    "loading tesseract core": "getting the text reader ready…",
    "initializing tesseract": "getting the text reader ready…",
    "loading language traineddata": "loading english text recognition…",
    "initializing api": "preparing to read the bill…",
    "recognizing text": "reading item names and prices…",
  };
  status.textContent = statusLabels[message.status] || "reading your bill…";
  if (message.status === "recognizing text") {
    progress.hidden = false;
    progress.value = message.progress || 0;
  } else {
    progress.hidden = message.status !== "loading language traineddata";
    progress.value = message.progress || 0;
  }
}

function updateOcrButtonState() {
  const status = document.querySelector("#photo-status");
  const error = document.querySelector("#ocr-error");
  const progress = document.querySelector("#ocr-progress");
  const upload = document.querySelector(".upload-button");
  const buttonStack = document.querySelector(".button-stack");
  const receiptInput = document.querySelector("#receipt-photo");
  if (receiptInput) receiptInput.disabled = false;

  if (progress) progress.hidden = true;
  if (status) status.textContent = state.ocrMessage || "";
  if (error) error.textContent = state.ocrError || "";
  if (upload) {
    upload.textContent = state.ocrBusy ? "reading…" : "upload your bill.";
  }

  if (buttonStack && state.ocrReady) {
    const manual = buttonStack.querySelector('[name="mode"][value="manual"]');
    const separator = buttonStack.querySelector(".or-copy");
    const uploadLabel = buttonStack.querySelector(".upload-button");
    if (manual) manual.remove();
    if (separator) separator.remove();
    if (uploadLabel) uploadLabel.remove();

    let review = buttonStack.querySelector('[name="mode"][value="ocr"]');
    if (!review) {
      review = document.createElement("button");
      review.className = "button button-primary";
      review.type = "submit";
      review.name = "mode";
      review.value = "ocr";
      buttonStack.prepend(review);
    }
    review.textContent = `Review ${state.items.length} items`;
  }
  persistState();
}

function updateOcrBusyState() {
  const status = document.querySelector("#photo-status");
  const progress = document.querySelector("#ocr-progress");
  const upload = document.querySelector(".upload-button");
  const receiptInput = document.querySelector("#receipt-photo");
  if (status) status.textContent = "reading your bill…";
  if (progress) {
    progress.hidden = false;
    progress.value = 0;
  }
  if (upload) upload.textContent = "reading…";
  if (receiptInput) receiptInput.disabled = true;
}

async function readReceipt(file) {
  state.ocrBusy = true;
  state.ocrReady = false;
  state.ocrError = "";
  state.ocrMessage = "getting the text reader ready…";
  updateOcrBusyState();

  let worker;
  try {
    const image = await createImageBitmap(file);
    const maxDimension = 4000;
    const upscale = Math.min(2.5, Math.max(1.5, 1800 / Math.min(image.width, image.height)));
    const scale = Math.min(upscale, maxDimension / Math.max(image.width, image.height));
    const width = Math.max(1, Math.round(image.width * scale));
    const height = Math.max(1, Math.round(image.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { alpha: false });
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.drawImage(image, 0, 0, width, height);

    context.filter = "grayscale(1) contrast(1.55)";
    context.drawImage(canvas, 0, 0);
    context.filter = "none";

    const monochrome = document.createElement("canvas");
    monochrome.width = width;
    monochrome.height = height;
    const monoContext = monochrome.getContext("2d", { alpha: false });
    monoContext.drawImage(canvas, 0, 0);
    const pixels = monoContext.getImageData(0, 0, width, height);
    const histogram = new Array(256).fill(0);
    for (let offset = 0; offset < pixels.data.length; offset += 4) {
      const luminance =
        pixels.data[offset] * 0.299 +
        pixels.data[offset + 1] * 0.587 +
        pixels.data[offset + 2] * 0.114;
      histogram[Math.round(luminance)] += 1;
    }
    const pixelCount = width * height;
    let threshold = 150;
    let weightedTotal = 0;
    let bestVariance = 0;
    let sum = 0;
    let weightBackground = 0;
    for (let index = 0; index < 256; index += 1) sum += index * histogram[index];
    for (let index = 0; index < 256; index += 1) {
      weightBackground += histogram[index];
      if (!weightBackground) continue;
      const weightForeground = pixelCount - weightBackground;
      if (!weightForeground) break;
      weightedTotal += index * histogram[index];
      const meanBackground = weightedTotal / weightBackground;
      const meanForeground = (sum - weightedTotal) / weightForeground;
      const variance =
        weightBackground *
        weightForeground *
        (meanBackground - meanForeground) *
        (meanBackground - meanForeground);
      if (variance > bestVariance) {
        bestVariance = variance;
        threshold = index;
      }
    }
    for (let offset = 0; offset < pixels.data.length; offset += 4) {
      const luminance =
        pixels.data[offset] * 0.299 +
        pixels.data[offset + 1] * 0.587 +
        pixels.data[offset + 2] * 0.114;
      const value = luminance > threshold ? 255 : 0;
      pixels.data[offset] = value;
      pixels.data[offset + 1] = value;
      pixels.data[offset + 2] = value;
      pixels.data[offset + 3] = 255;
    }
    monoContext.putImageData(pixels, 0, 0);
    image.close();

    worker = await createWorker("eng", 1, {
      logger: updateOcrProgress,
    });
    await worker.setParameters({
      tessedit_pageseg_mode: "6",
      preserve_interword_spaces: "1",
    });
    const firstPass = await worker.recognize(canvas);

    await worker.setParameters({
      tessedit_pageseg_mode: "11",
      preserve_interword_spaces: "1",
    });
    const secondPass = await worker.recognize(monochrome);

    const firstParsed = parseReceiptText(firstPass.data.text);
    const secondParsed = parseReceiptText(secondPass.data.text);
    const score = (parsed) => {
      const hugePriceCount = parsed.items.filter((item) => item.price >= 5000).length;
      const highItemCountPenalty = parsed.items.length > 30 ? (parsed.items.length - 30) * 25 : 0;
      return (
        parsed.items.length * 6 +
        (parsed.total ? 30 : 0) +
        (parsed.taxAmount ? 8 : 0) +
        hugePriceCount * 40 -
        highItemCountPenalty
      );
    };
    const parsed = score(secondParsed) > score(firstParsed) ? secondParsed : firstParsed;

    state.items = parsed.items;
    state.expectedTotal = parsed.total;
    const subtotal = parsed.items.reduce((sum, item) => sum + item.price, 0);
    state.taxRate = parsed.taxAmount && subtotal
      ? Math.round((parsed.taxAmount / subtotal) * 1000) / 10
      : parsed.taxRate ? Number(parsed.taxRate) : 0;
    if (!state.items.length) {
      state.ocrMessage = "uh oh! we couldn’t figure out what you ate. try uploading again, or enter manually.";
      state.ocrReady = false;
    } else {
      state.ocrReady = true;
      state.ocrMessage = `${state.items.length} ${state.items.length === 1 ? "item" : "items"} found${parsed.total ? ` · bill total ${formatMoney(Number(parsed.total))}` : ""}. check them before splitting.`;
      state.ocrError = "";
    }
    persistState();
  } catch (error) {
    console.error("Receipt OCR failed", error);
    state.ocrError = "we couldn’t read this photo. try a clear, straight-on picture, or enter the items by hand.";
    state.ocrMessage = "";
  } finally {
    if (worker) await worker.terminate();
    state.ocrBusy = false;
    updateOcrButtonState();
  }
}

function shell(content) {
  return `
    <div class="app-shell">
      <header class="topbar">
        <div class="wordmark" aria-label="Saunf">saunf!</div>
      </header>
      <main class="screen">${content}</main>
    </div>
  `;
}

function renderSetup() {
  return shell(`
    <section class="intro setup-intro">
      <h1>yum.<br>let’s split<br>your bill.</h1>
    </section>

    <form id="setup-form" class="form-stack">
      <label class="field">
        <span>payer name</span>
        <input name="payerName" autocomplete="name" maxlength="40" placeholder="e.g. riddhi..." required value="${escapeHtml(state.payerName)}" />
      </label>
      <label class="field">
        <span>upi id</span>
        <input name="upiId" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="80" placeholder="name@bank" required value="${escapeHtml(state.upiId)}" />
      </label>

      <div class="photo-field">
        <input id="receipt-photo" type="file" accept="image/*" aria-label="Choose a photo of the bill" ${state.ocrBusy ? "disabled" : ""} />
        <div class="ocr-feedback" aria-live="polite">
          <p id="photo-status" class="field-hint">${escapeHtml(state.ocrMessage || "")}</p>
          <progress id="ocr-progress" class="ocr-progress" ${state.ocrBusy ? "" : "hidden"} max="1" value="0"></progress>
          <p id="ocr-error" class="error-message" role="alert">${escapeHtml(state.ocrError)}</p>
        </div>
        <div id="photo-preview">${state.receiptPhotoUrl ? `<img class="receipt-preview" src="${state.receiptPhotoUrl}" alt="Bill photo reference" />` : ""}</div>
      </div>

      <p id="setup-error" class="error-message" role="alert"></p>
      <div class="button-stack">
        ${state.ocrReady ? `<button class="button button-primary" type="submit" name="mode" value="ocr">Review ${state.items.length} items</button>` : ""}
        ${state.ocrReady ? "" : `<button class="button button-primary" type="submit" name="mode" value="manual">enter items manually</button>
        <p class="or-copy">or</p>
        <label class="button button-primary upload-button" for="receipt-photo">${state.ocrBusy ? "reading…" : "upload your bill."}</label>`}
        <button class="text-button sample-button" type="submit" name="mode" value="sample">try a sample</button>
      </div>
    </form>
  `);
}

function renderReview() {
  const items = state.items.length
    ? state.items
        .map(
          (item, index) => `
            <div class="bill-line" data-line="${index}">
              <label class="sr-only" for="item-name-${index}">Item ${index + 1} name</label>
              <input id="item-name-${index}" class="line-name" name="itemName" maxlength="60" required value="${escapeHtml(item.name)}" aria-label="Item ${index + 1} name" />
              <div class="line-price-wrap">
                <span>₹</span>
                <label class="sr-only" for="item-price-${index}">Item ${index + 1} price in rupees</label>
                <input id="item-price-${index}" class="line-price" name="itemPrice" type="number" min="0.01" step="0.01" required value="${Number(item.price).toFixed(2)}" aria-label="Item ${index + 1} price in rupees" />
              </div>
              <button class="remove-line" type="button" data-action="remove-item" data-index="${index}" aria-label="Remove ${escapeHtml(item.name)}">×</button>
            </div>
          `,
        )
        .join("")
    : `<p class="empty-note">add the items and prices from the bill.</p>`;

  return shell(`
    <section class="intro">
      <h1 class="review-heading">are all the items from your bill here?</h1>
      <p class="supporting">add, remove or modify items if needed.</p>
    </section>

    <form id="bill-form" class="form-stack">
      <div class="bill-list" id="bill-list">${items}</div>
      <button class="button button-secondary add-item" type="button" data-action="add-item">+ add item</button>
      <div class="charges editable-charges">
        <label class="field compact-field">
          <span>tax (%)</span>
          <input name="taxRate" type="number" min="0" max="100" step="0.1" value="${state.taxRate}" />
        </label>
      </div>
      <input name="expectedTotal" type="hidden" value="${escapeHtml(state.expectedTotal)}" />

      <div class="bill-total">
        <div><span>tax</span><strong id="charges-preview">${formatMoney(billTotal() - billSubtotal())}</strong></div>
        <div class="total-row"><span>total</span><strong id="total-preview">${formatMoney(billTotal())}</strong></div>
      </div>
      <p id="bill-error" class="error-message" role="alert"></p>
      <button class="button button-primary" type="submit">continue</button>
      <button class="text-button back-button" type="button" data-action="back">back</button>
    </form>
  `);
}

function renderClaim() {
  const itemRows = state.items
    .map((item) => {
      const previousClaimants = state.people.filter((person) => person.claims.includes(item.id));
      const selected = state.currentClaims.includes(item.id);
      const claimantCount = previousClaimants.length + (selected ? 1 : 0);
      const currentPersonIndex = state.editingPersonId
        ? state.people.findIndex((person) => person.id === state.editingPersonId)
        : state.people.length;
      const paletteIndex = selected
        ? Math.max(0, currentPersonIndex) % 4
        : previousClaimants.length
          ? state.people.findIndex((person) => person.id === previousClaimants[0].id) % 4
          : 0;
      const plateTone = ["violet", "olive", "peach", "blue"][paletteIndex];
      return `
        <button class="claim-plate${selected ? " is-selected" : ""} plate-${plateTone}" type="button" data-action="toggle-claim" data-item-id="${item.id}" aria-pressed="${selected}" ${state.claimPhase === "plates" && state.currentName.trim() ? "" : "disabled"}>
          <span class="plate-orb" aria-hidden="true">${claimantCount > 0 ? claimantCount : ""}</span>
          <span class="claim-item-name">${escapeHtml(item.name)}</span>
        </button>
      `;
    })
    .join("");

  if (state.claimPhase === "pass") {
    const people = state.people.length
      ? state.people
          .map((person, index) => `
            <div class="person-avatar">
              <span class="empty-avatar avatar-${index % 4}" aria-hidden="true"></span>
              <span>${escapeHtml(person.name)}</span>
            </div>
          `)
          .join("")
      : "";
    return shell(`
      <section class="intro pass-intro">
        <h1>pass the parcel !</h1>
        <p class="supporting">add your name, pick your plates,<br>pass!</p>
      </section>
      <div class="pass-panel">
        <label class="field">
          <input id="claim-name" autocomplete="off" maxlength="40" placeholder="name here..." value="${escapeHtml(state.currentName)}" />
        </label>
        <p id="claim-error" class="error-message" role="alert"></p>
        <p class="already-title">who’s already in</p>
        ${people ? `<div class="people-avatars">${people}</div>` : `<div class="people-avatars empty-avatars"><span class="empty-avatar"></span><span class="empty-avatar"></span><span class="empty-avatar"></span></div>`}
      </div>
      <div class="bottom-actions">
        <button class="button button-primary" type="button" data-action="start-claiming">pick plates</button>
        ${state.people.length ? `<button class="text-button finish-button" type="button" data-action="finish-claims">finish split</button>` : ""}
      </div>
    `);
  }

  return shell(`
    <section class="intro plate-intro">
      <h1>what did you eat ?</h1>
      <p class="supporting">click on the plates you dug into!</p>
    </section>
    <div class="plate-screen">
      <p id="claim-error" class="error-message" role="alert"></p>
      <div class="plate-grid">${itemRows}</div>
      <div class="bottom-actions">
        <button class="button button-primary" type="button" data-action="save-claim">pass the phone !</button>
        <button class="text-button finish-button" type="button" data-action="edit-bill">edit bill</button>
        ${state.people.length ? `<button class="text-button finish-button" type="button" data-action="finish-claims">finish split</button>` : ""}
      </div>
    </div>
  `);
}

function renderResolve() {
  const unclaimedItems = state.items.filter(
    (item) => !state.people.some((person) => person.claims.includes(item.id)),
  );

  const resolutionRows = unclaimedItems.length
    ? unclaimedItems
        .map(
          (item) => {
            const resolution = state.resolutions[item.id] || "split";
            const selectedIds = resolution.startsWith("person:")
              ? resolution.slice(7).split(",").filter(Boolean)
              : [];
            const summary = resolution === "split"
              ? "split across everyone"
              : state.people
                  .filter((person) => selectedIds.includes(person.id))
                  .map((person) => person.name)
                  .join(", ") || "split across everyone";
            const peopleOptions = state.people
              .map((person) => `
                <label class="resolve-option">
                  <input type="checkbox" data-resolution-id="${item.id}" data-person-id="${person.id}" ${selectedIds.includes(person.id) ? "checked" : ""} />
                  <span>${escapeHtml(person.name)}</span>
                </label>
              `)
              .join("");

            return `
              <div class="resolve-row">
                <div>
                  <strong>${escapeHtml(item.name)}</strong>
                  <span>${formatMoney(item.price)}</span>
                </div>
                <details class="resolve-picker" data-resolution-picker="${item.id}">
                  <summary>${escapeHtml(summary)}</summary>
                  <div class="resolve-options">
                    <label class="resolve-option">
                      <input type="checkbox" data-resolution-id="${item.id}" data-split-all ${resolution === "split" ? "checked" : ""} />
                      <span>split across everyone</span>
                    </label>
                    ${peopleOptions}
                  </div>
                </details>
              </div>
            `;
          },
        )
        .join("")
    : `<p class="empty-note">Every item has a claim.</p>`;

  return shell(`
    <section class="intro">
      <h1>um, who ate this?</h1>
      <p class="supporting">these items are unaccounted for. click on them to assign them.</p>
    </section>
    <div class="resolve-list">${resolutionRows}</div>
    <div class="form-stack">
      <button class="button button-primary" type="button" data-action="lock">finish split</button>
      <button class="text-button back-button" type="button" data-action="back-to-claims">back</button>
    </div>
  `);
}

function allocateProportionally(total, weights) {
  const positiveWeights = weights.map((weight) => Math.max(0, weight));
  const denominator = positiveWeights.reduce((sum, weight) => sum + weight, 0);
  if (!denominator || !total) return positiveWeights.map(() => 0);

  const allocations = positiveWeights.map((weight) => Math.floor((total * weight) / denominator));
  let remainder = total - allocations.reduce((sum, amount) => sum + amount, 0);
  const order = positiveWeights
    .map((weight, index) => ({
      index,
      remainder: (total * weight) % denominator,
    }))
    .sort((left, right) => right.remainder - left.remainder);

  for (let index = 0; index < remainder; index += 1) {
    allocations[order[index % order.length].index] += 1;
  }
  return allocations;
}

function getSplit() {
  const people = [...state.people];
  const ensurePayer = () => {
    let payer = people.find((person) => person.name.toLowerCase() === state.payerName.toLowerCase());
    if (!payer) {
      payer = { id: crypto.randomUUID(), name: state.payerName, claims: [] };
      people.push(payer);
    }
    return payer;
  };

  const lineShares = new Map(people.map((person) => [person.id, []]));
  const baseShares = new Map(people.map((person) => [person.id, 0]));

  state.items.forEach((item) => {
    let recipients = people.filter((person) => person.claims.includes(item.id));
    if (!recipients.length) {
      const resolution = state.resolutions[item.id] || "split";
      if (resolution === "payer") {
        recipients = [ensurePayer()];
      } else if (resolution.startsWith("person:")) {
        const personIds = resolution.slice(7).split(",").filter(Boolean);
        recipients = people.filter((person) => personIds.includes(person.id));
        if (!recipients.length) recipients = people;
      } else {
        recipients = people;
      }
    }

    const shares = allocateProportionally(rupeesToPaise(item.price), recipients.map(() => 1));
    recipients.forEach((person, index) => {
      if (!baseShares.has(person.id)) {
        baseShares.set(person.id, 0);
        lineShares.set(person.id, []);
      }
      const amount = shares[index];
      baseShares.set(person.id, baseShares.get(person.id) + amount);
      lineShares.get(person.id).push({
        itemName: item.name,
        amount,
        sharedWith: recipients.length,
      });
    });
  });

  const subtotal = [...baseShares.values()].reduce((sum, value) => sum + value, 0);
  const tax = Math.round(subtotal * state.taxRate / 100);
  const personShares = people.map((person) => baseShares.get(person.id) || 0);
  const taxShares = allocateProportionally(tax, personShares);

  return people.map((person, index) => ({
    ...person,
    lines: lineShares.get(person.id) || [],
    subtotal: personShares[index],
    tax: taxShares[index],
    service: 0,
    total: personShares[index] + taxShares[index],
    isPayer: person.name.toLowerCase() === state.payerName.toLowerCase(),
  }));
}

function upiPaymentUri(person, split) {
  const params = new URLSearchParams({
    pa: state.upiId,
    pn: state.payerName,
    am: (split.total / 100).toFixed(2),
    cu: "INR",
    tn: `Saunf bill - ${person.name}`,
  });
  return `upi://pay?${params.toString()}`;
}

function renderSplit() {
  const splits = getSplit();
  const total = splits.reduce((sum, person) => sum + person.total, 0);
  const rows = splits
    .map((person, index) => {
      const lineRows = person.lines
        .map(
          (line) => `
            <div class="detail-line">
              <span>${escapeHtml(line.itemName)}${line.sharedWith > 1 ? `<small>Shared by ${line.sharedWith}</small>` : ""}</span>
              <strong>${formatCents(line.amount)}</strong>
            </div>
          `,
        )
        .join("");
      const payment = person.isPayer
        ? ""
        : person.total > 0
          ? `
            <div class="payment-block">
              <p class="payment-instruction">scan with your upi app to pay ${escapeHtml(state.payerName)}.</p>
              <canvas class="qr-code" data-qr-index="${index}" aria-label="UPI payment QR for ${escapeHtml(person.name)}"></canvas>
              <p class="upi-id">${escapeHtml(state.upiId)}</p>
              <button class="text-button copy-button" type="button" data-action="copy-upi">copy upi id</button>
              <p class="copy-status" aria-live="polite"></p>
            </div>
          `
          : `<p class="payer-note">no payment due.</p>`;

      return `
        <details class="person-row person-color-${index % 4}">
          <summary>
            <span class="person-name">${escapeHtml(person.name)}${person.isPayer ? `<small>host</small>` : ""}</span>
            <strong>${formatCents(person.total)}</strong>
          </summary>
          <div class="person-details">
            <div class="detail-lines">${lineRows || `<p class="empty-note">no items claimed.</p>`}</div>
            <div class="detail-line"><span>items</span><strong>${formatCents(person.subtotal)}</strong></div>
            <div class="detail-line"><span>tax (${state.taxRate}%)</span><strong>${formatCents(person.tax)}</strong></div>
            <div class="detail-line detail-total"><span>total</span><strong>${formatCents(person.total)}</strong></div>
            ${payment}
          </div>
        </details>
      `;
    })
    .join("");

  return shell(`
    <section class="intro">
      <h1>all done!</h1>
      <p class="supporting">here’s the split.</p>
    </section>

    <div class="settlement-header">
      <span>total</span>
      <strong>${formatCents(total)}</strong>
    </div>
    <p class="payee-line">host ${escapeHtml(state.payerName)} <span>${escapeHtml(state.upiId)}</span></p>
    <section class="people-list" aria-label="People and their totals">${rows}</section>
    <button class="text-button new-bill-button" type="button" data-action="new-bill">start a new bill</button>
  `);
}

function render() {
  const screens = {
    setup: renderSetup,
    review: renderReview,
    claim: renderClaim,
    resolve: renderResolve,
    split: renderSplit,
  };
  app.innerHTML = screens[state.step]();
  persistState();
  bindEvents();
  if (state.step === "split") drawPaymentCodes();
}

function showError(selector, message) {
  const element = document.querySelector(selector);
  if (element) element.textContent = message;
}

function bindEvents() {
  const setupForm = document.querySelector("#setup-form");
  if (setupForm) {
    setupForm.addEventListener("input", () => {
      const formData = new FormData(setupForm);
      state.payerName = String(formData.get("payerName") || "").trim();
      state.upiId = String(formData.get("upiId") || "").trim();
      persistState();
    });
    setupForm.addEventListener("submit", (event) => {
      event.preventDefault();
      const formData = new FormData(setupForm, event.submitter);
      state.payerName = String(formData.get("payerName") || "").trim();
      state.upiId = String(formData.get("upiId") || "").trim();
      const mode = formData.get("mode");
      if (!state.payerName || !/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+$/.test(state.upiId)) {
        showError("#setup-error", "enter your name and a valid upi id to continue.");
        return;
      }
      if (mode === "sample") {
        state.items = sampleItems.map((item) => ({ ...item }));
        state.taxRate = 5;
        state.expectedTotal = "1870";
      } else if (mode === "manual") {
        state.items = [];
        state.taxRate = 5;
        state.expectedTotal = "";
      } else if (!state.items.length) {
        showError("#setup-error", "read a bill photo first, or enter items by hand.");
        return;
      }
      state.people = [{
        id: crypto.randomUUID(),
        name: state.payerName,
        claims: [],
      }];
      state.currentName = state.payerName;
      state.currentClaims = [];
      state.editingPersonId = null;
      state.claimPhase = "plates";
      state.resolutions = {};
      state.step = "review";
      render();
    });
  }

  const photoInput = document.querySelector("#receipt-photo");
  if (photoInput) {
    photoInput.addEventListener("change", () => {
      const file = photoInput.files?.[0];
      if (!file) return;
      if (state.receiptPhotoUrl) URL.revokeObjectURL(state.receiptPhotoUrl);
      state.receiptName = file.name;
      state.receiptPhotoUrl = URL.createObjectURL(file);
      state.ocrError = "";
      if (!file.type.startsWith("image/")) {
        state.ocrError = "choose an image file of the bill.";
        render();
        return;
      }
      if (file.size > 20 * 1024 * 1024) {
        state.ocrError = "this photo is larger than 20 mb. choose a smaller image.";
        render();
        return;
      }
      readReceipt(file);
    });
  }

  const billForm = document.querySelector("#bill-form");
  if (billForm) {
    billForm.addEventListener("input", updateBillPreview);
    billForm.addEventListener("submit", (event) => {
      event.preventDefault();
      const result = readBillForm();
      if (result.error) {
        showError("#bill-error", result.error);
        return;
      }
      Object.assign(state, result.values);
      const validItemIds = new Set(state.items.map((item) => item.id));
      state.people.forEach((person) => {
        person.claims = person.claims.filter((itemId) => validItemIds.has(itemId));
      });
      state.currentClaims = state.currentClaims.filter((itemId) => validItemIds.has(itemId));
      if (!state.returnToClaimFromEdit) {
        const payer = state.people.find((person) => person.name.toLowerCase() === state.payerName.toLowerCase());
        state.editingPersonId = payer?.id || null;
        state.currentName = state.payerName;
        state.currentClaims = payer ? [...payer.claims] : [];
      }
      state.returnToClaimFromEdit = false;
      state.claimPhase = "plates";
      state.step = "claim";
      render();
    });
  }

  const claimName = document.querySelector("#claim-name");
  if (claimName) {
    claimName.addEventListener("input", () => {
      state.currentName = claimName.value;
      const matchingPerson = state.people.find(
        (person) => person.name.toLowerCase() === state.currentName.trim().toLowerCase(),
      );
      state.editingPersonId = matchingPerson?.id || null;
      state.currentClaims = matchingPerson ? [...matchingPerson.claims] : [];
      refreshClaimButtons();
      showError("#claim-error", "");
      persistState();
    });
  }

  app.querySelectorAll(".person-row").forEach((row) => {
    row.addEventListener("toggle", () => {
      if (row.open) {
        app.querySelectorAll(".person-row").forEach((otherRow) => {
          if (otherRow !== row) otherRow.open = false;
        });

      }
    });
  });

  app.querySelectorAll("[data-resolution-id][data-person-id], [data-resolution-id][data-split-all]").forEach((input) => {
    input.addEventListener("change", () => {
      const itemId = input.dataset.resolutionId;
      const picker = app.querySelector(`[data-resolution-picker="${itemId}"]`);
      const splitAll = picker?.querySelector("[data-split-all]");
      const personInputs = [...(picker?.querySelectorAll("[data-person-id]") || [])];

      if (input.dataset.splitAll) {
        if (input.checked) personInputs.forEach((personInput) => { personInput.checked = false; });
        state.resolutions[itemId] = "split";
      } else {
        if (input.checked) {
          if (splitAll) splitAll.checked = false;
        }
        const selectedIds = personInputs.filter((personInput) => personInput.checked).map((personInput) => personInput.dataset.personId);
        state.resolutions[itemId] = selectedIds.length ? `person:${selectedIds.join(",")}` : "split";
        if (!selectedIds.length && splitAll) splitAll.checked = true;
      }

      const summary = picker?.querySelector("summary");
      if (summary) {
        if (state.resolutions[itemId] === "split") {
          summary.textContent = "split across everyone";
        } else {
          const selectedNames = personInputs
            .filter((personInput) => personInput.checked)
            .map((personInput) => personInput.nextElementSibling?.textContent || "")
            .filter(Boolean);
          summary.textContent = selectedNames.join(", ");
        }
      }
      persistState();
    });
  });
}

function collectBillForm() {
  const form = document.querySelector("#bill-form");
  const formData = new FormData(form);
  const names = formData.getAll("itemName").map((value) => String(value).trim());
  const prices = formData.getAll("itemPrice").map((value) => Number(value));
  const items = names.map((name, index) => ({
    id: state.items[index]?.id || crypto.randomUUID(),
    name,
    price: prices[index],
  }));
  return {
    items,
    taxRate: Number(formData.get("taxRate")),
    expectedTotal: String(formData.get("expectedTotal") || "").trim(),
  };
}

function readBillForm() {
  const values = collectBillForm();
  if (!values.items.length || values.items.some((item) => !item.name || !Number.isFinite(item.price) || item.price <= 0)) {
    return { error: "add a name and a price greater than zero for each item." };
  }
  if (
    !Number.isFinite(values.taxRate) ||
    values.taxRate < 0 ||
    values.taxRate > 100
  ) {
    return { error: "enter a valid tax percentage." };
  }
  if (values.expectedTotal && Number(values.expectedTotal) < 0) {
    return { error: "enter a valid total from the bill." };
  }

  const subtotal = values.items.reduce((sum, item) => sum + item.price, 0);
  const calculatedTotal = Math.round(subtotal * (1 + values.taxRate / 100) * 100) / 100;
  if (values.expectedTotal && Math.abs(calculatedTotal - Number(values.expectedTotal)) >= 0.01) {
    return {
      error: `The calculated total is ${formatMoney(calculatedTotal)}, but the bill says ${formatMoney(Number(values.expectedTotal))}. Check the items and charges.`,
    };
  }
  return { values };
}

function updateBillPreview() {
  const form = document.querySelector("#bill-form");
  if (!form) return;
  const values = collectBillForm();
  Object.assign(state, values);
  persistState();
  if (!Number.isFinite(values.taxRate)) return;
  const subtotal = values.items.reduce((sum, item) => sum + (Number.isFinite(item.price) ? item.price : 0), 0);
  const total = Math.round(subtotal * (1 + values.taxRate / 100) * 100) / 100;
  let mismatchMessage = "";
  if (values.expectedTotal && Number(values.expectedTotal) >= 0 && Math.abs(total - Number(values.expectedTotal)) >= 0.01) {
    mismatchMessage = `the calculated total is ${formatMoney(total)}. check the bill total and item amounts.`;
  }
  const subtotalPreview = document.querySelector("#subtotal-preview");
  if (subtotalPreview) subtotalPreview.textContent = formatMoney(subtotal);
  const chargesPreview = document.querySelector("#charges-preview");
  if (chargesPreview) chargesPreview.textContent = formatMoney(total - subtotal);
  const totalPreview = document.querySelector("#total-preview");
  if (totalPreview) totalPreview.textContent = formatMoney(total);
  showError("#bill-error", mismatchMessage);
}

function refreshClaimButtons() {
  const hasName = Boolean(state.currentName.trim());
  app.querySelectorAll('[data-action="toggle-claim"]').forEach((button) => {
    const selected = state.currentClaims.includes(button.dataset.itemId);
    button.disabled = !hasName;
    button.classList.toggle("is-selected", selected);
    button.setAttribute("aria-pressed", String(selected));
    const plateOrb = button.querySelector(".plate-orb");
    if (plateOrb) {
      const previousClaimants = state.people.filter((person) =>
        person.claims.includes(button.dataset.itemId),
      );
      const count = previousClaimants.length + (selected ? 1 : 0);
      plateOrb.textContent = count > 0 ? String(count) : "";
    }
    const check = button.querySelector(".claim-check");
    if (check) check.textContent = selected ? "✓" : "";
  });
  const saveButton = app.querySelector('[data-action="save-claim"]');
  if (saveButton) {
    saveButton.textContent = "pass the phone !";
  }
  const instruction = app.querySelector(".claim-instruction");
  if (instruction) {
    instruction.textContent = state.editingPersonId
      ? "Add or remove items from this person's claim."
      : "Add your name, then tap your items.";
  }
}

function commitCurrentClaim() {
  const name = state.currentName.trim();
  if (!name) return false;

  const existingPerson = state.editingPersonId
    ? state.people.find((person) => person.id === state.editingPersonId)
    : state.people.find((person) => person.name.toLowerCase() === name.toLowerCase());

  if (existingPerson) {
    existingPerson.name = name;
    existingPerson.claims = [...state.currentClaims];
  } else {
    state.people.push({
      id: crypto.randomUUID(),
      name,
      claims: [...state.currentClaims],
    });
  }

  state.currentName = "";
  state.currentClaims = [];
  state.editingPersonId = null;
  state.claimPhase = "pass";
  return true;
}

function handleAction(event) {
  const button = event.target.closest("[data-action]");
  if (!button) return;
  const action = button.dataset.action;

  if (action === "back") {
    const result = collectBillForm();
    state.items = result.items;
    state.taxRate = result.taxRate;
    state.expectedTotal = result.expectedTotal;
    state.step = "setup";
    render();
  }

  if (action === "add-item") {
    const result = collectBillForm();
    state.items = result.items;
    state.taxRate = result.taxRate;
    state.expectedTotal = result.expectedTotal;
    const newItem = { id: crypto.randomUUID(), name: "", price: 0 };
    state.items.push(newItem);
    persistState();

    const index = state.items.length - 1;
    const row = document.createElement("div");
    row.className = "bill-line";
    row.dataset.line = String(index);
    row.innerHTML = `
      <label class="sr-only" for="item-name-${index}">Item ${index + 1} name</label>
      <input id="item-name-${index}" class="line-name" name="itemName" maxlength="60" required value="" aria-label="Item ${index + 1} name" />
      <div class="line-price-wrap">
        <span>₹</span>
        <label class="sr-only" for="item-price-${index}">Item ${index + 1} price in rupees</label>
        <input id="item-price-${index}" class="line-price" name="itemPrice" type="number" min="0.01" step="0.01" required value="0.00" aria-label="Item ${index + 1} price in rupees" />
      </div>
      <button class="remove-line" type="button" data-action="remove-item" data-index="${index}" aria-label="Remove item">×</button>
    `;
    document.querySelector("#bill-list")?.append(row);
    updateBillPreview();
    row.querySelector(".line-name")?.focus();
  }

  if (action === "remove-item") {
    const result = collectBillForm();
    const removeIndex = Number(button.dataset.index);
    state.items = result.items.filter((_, index) => index !== removeIndex);
    state.taxRate = result.taxRate;
    state.expectedTotal = result.expectedTotal;
    persistState();
    const row = button.closest(".bill-line");
    if (row) row.remove();
    const remaining = app.querySelectorAll(".bill-line");
    remaining.forEach((line, index) => {
      const nameInput = line.querySelector(".line-name");
      const priceInput = line.querySelector(".line-price");
      const removeButton = line.querySelector(".remove-line");
      if (nameInput) nameInput.id = `item-name-${index}`;
      if (priceInput) priceInput.id = `item-price-${index}`;
      if (removeButton) removeButton.dataset.index = String(index);
      const nameLabel = line.querySelector(`label[for^="item-name-"]`);
      const priceLabel = line.querySelector(`label[for^="item-price-"]`);
      if (nameLabel) nameLabel.textContent = `Item ${index + 1} name`;
      if (nameInput) nameInput.setAttribute("aria-label", `Item ${index + 1} name`);
      if (priceLabel) priceLabel.textContent = `Item ${index + 1} price in rupees`;
      if (priceInput) priceInput.setAttribute("aria-label", `Item ${index + 1} price in rupees`);
    });
    updateBillPreview();
  }

  if (action === "toggle-claim") {
    const itemId = button.dataset.itemId;
    state.currentClaims = state.currentClaims.includes(itemId)
      ? state.currentClaims.filter((id) => id !== itemId)
      : [...state.currentClaims, itemId];
    const selected = state.currentClaims.includes(itemId);
    button.classList.toggle("is-selected", selected);
    button.setAttribute("aria-pressed", String(selected));
    const orb = button.querySelector(".plate-orb");
    if (orb) {
      const existingClaims = state.people.filter((person) => person.claims.includes(itemId)).length;
      orb.textContent = existingClaims + (selected ? 1 : 0) > 0
        ? String(existingClaims + (selected ? 1 : 0))
        : "";
    }
    refreshClaimButtons();
    persistState();
  }

  if (action === "start-claiming") {
    const name = String(document.querySelector("#claim-name")?.value || state.currentName).trim();
    if (!name) {
      showError("#claim-error", "add your name before choosing plates.");
      document.querySelector("#claim-name")?.focus();
      return;
    }
    state.currentName = name;
    const existingPerson = state.people.find((person) => person.name.toLowerCase() === name.toLowerCase());
    if (existingPerson) {
      state.editingPersonId = existingPerson.id;
      state.currentClaims = [...existingPerson.claims];
    } else {
      state.editingPersonId = null;
      state.currentClaims = [];
    }
    state.claimPhase = "plates";
    render();
  }

  if (action === "save-claim") {
    if (!state.currentName.trim()) {
      showError("#claim-error", "add your name before choosing items.");
      document.querySelector("#claim-name")?.focus();
      return;
    }
    commitCurrentClaim();
    render();
    document.querySelector("#claim-name")?.focus();
  }

  if (action === "edit-bill") {
    state.returnToClaimFromEdit = true;
    state.step = "review";
    render();
  }

  if (action === "finish-claims") {
    commitCurrentClaim();
    const unclaimed = state.items.filter(
      (item) => !state.people.some((person) => person.claims.includes(item.id)),
    );
    state.step = unclaimed.length ? "resolve" : "split";
    render();
  }

  if (action === "back-to-claims") {
    state.step = "claim";
    render();
  }

  if (action === "lock") {
    state.step = "split";
    render();
  }

  if (action === "copy-upi") {
    copyUpiId(button);
  }

  if (action === "new-bill") {
    localStorage.removeItem(storageKey);
    window.location.reload();
  }
}

async function copyUpiId(button) {
  const status = button.parentElement.querySelector(".copy-status");
  try {
    await navigator.clipboard.writeText(state.upiId);
    status.textContent = "upi id copied.";
  } catch (error) {
    status.textContent = "could not copy here. select the upi id above.";
  }
}

async function drawPaymentCodes() {
  const splits = getSplit();
  const canvases = app.querySelectorAll(".qr-code");
  for (const canvas of canvases) {
    const person = splits[Number(canvas.dataset.qrIndex)];
    try {
      await QRCode.toCanvas(canvas, upiPaymentUri(person, person), {
        width: 176,
        margin: 1,
        color: { dark: "#252621", light: "#ffffff" },
        errorCorrectionLevel: "M",
      });
    } catch (error) {
      const message = document.createElement("p");
      message.className = "error-message";
      message.textContent = "could not create this qr. use the upi id above.";
      canvas.replaceWith(message);
    }
  }
}

function initialize() {
  restoreState();
  app.addEventListener("click", handleAction);
  render();
}

initialize();
