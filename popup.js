// popup.js — reads the current page plus every paginated result page.

(function initDate() {
  const d = new Date();
  d.setDate(d.getDate() - 7);
  document.getElementById("fromDate").value = d.toISOString().slice(0, 10);
})();

const CRM_COLUMNS = [
  "Seat ID", "Source", "Client", "Role", "Job Role/Specialty",
  "Required Skills", "Nice to Have Skills", "Job Description", "Start Date",
  "Band Low", "Band High", "Work Location State", "Work Remotely", "Status",
  "Service", "Sector", "Project Contact", "Project Contact Clean",
  "Owner Name", "Owner Name Clean", "Contact Email", "Date Added",
  "Applied Date", "Follow Up Date", "Filter Status", "Filter Fail Reason",
  "Fit Score", "Fit Summary", "Resume Link", "Cover Letter Link", "Notes",
  "Email Sent Date", "Email Subject", "Follow Up Sent", "Did I apply previously???"
];

document.getElementById("exportBtn").addEventListener("click", async () => {
  const button = document.getElementById("exportBtn");
  const status = document.getElementById("status");
  const fromDateStr = document.getElementById("fromDate").value;

  if (!fromDateStr) {
    status.textContent = "Pick a 'from' date first.";
    return;
  }

  button.disabled = true;
  status.textContent = "Reading page 1 and discovering pagination...";

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id) throw new Error("No active tab found.");

    const execution = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: "MAIN",
      func: readAllMarketplacePages,
      args: [fromDateStr]
    });

    const result = execution?.[0]?.result;
    if (!result) throw new Error("No result returned from the Marketplace page.");
    if (result.error) throw new Error(result.error);

    const records = Array.isArray(result.records) ? result.records : [];
    if (!records.length) {
      status.textContent =
        "No qualifying seat records were found.\n" +
        `Pages checked: ${result.pagesRead || 0}`;
      return;
    }

    const csv = buildCsv(records);
    downloadCsv(csv, `marketplace_seats_${fromDateStr}.csv`);

    status.textContent =
      `Exported ${records.length} unique seats.\n` +
      `Pages checked: ${result.pagesRead}\n` +
      `Rows examined: ${result.rowsExamined}\n` +
      `CSV downloaded.`;
  } catch (error) {
    console.error(error);
    status.textContent =
      "Export failed.\n" +
      (error?.message || String(error)) +
      "\nMake sure the active tab is the IBM Marketplace open-seat results page.";
  } finally {
    button.disabled = false;
  }
});

/*
 * Runs inside the IBM page's MAIN world.
 *
 * It uses the same pagination endpoint the page itself uses:
 * sortMatchingRecordsFind.spr?offSet=...
 */
async function readAllMarketplacePages(fromDateStr) {
  try {
    const cutoff = new Date(fromDateStr + "T00:00:00");

    function parseDate(value) {
      if (!value) return null;
      const match = String(value).match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
      if (!match) return null;
      const [, mm, dd, yyyy] = match;
      const parsed = new Date(
        `${yyyy}-${mm.padStart(2, "0")}-${dd.padStart(2, "0")}T00:00:00`
      );
      return Number.isNaN(parsed.getTime()) ? null : parsed;
    }

    function getCookieValue(name) {
      const prefix = `${name}=`;
      const part = document.cookie
        .split(";")
        .map(v => v.trim())
        .find(v => v.startsWith(prefix));
      return part ? decodeURIComponent(part.slice(prefix.length)) : "";
    }

    function normalizeResponse(payload) {
      if (Array.isArray(payload)) return payload;
      if (!payload || typeof payload !== "object") return [];

      // Common response shapes used by Dojo/ItemFile stores.
      const likelyKeys = ["records", "items", "data", "rows", "results"];
      for (const key of likelyKeys) {
        if (Array.isArray(payload[key])) return payload[key];
      }

      // Last-resort shallow scan for the first array containing seat objects.
      for (const value of Object.values(payload)) {
        if (
          Array.isArray(value) &&
          value.some(item => item && typeof item === "object" &&
            ("OPEN_SEAT_ID" in item || "OPEN_SEAT_TITLE" in item))
        ) {
          return value;
        }
      }
      return [];
    }

    async function parseResponse(response) {
      const text = await response.text();

      try {
        return normalizeResponse(JSON.parse(text));
      } catch (_) {}

      // Some legacy endpoints wrap JSON in text or JavaScript.
      const arrayStart = text.indexOf("[");
      const arrayEnd = text.lastIndexOf("]");
      if (arrayStart !== -1 && arrayEnd > arrayStart) {
        try {
          return normalizeResponse(JSON.parse(text.slice(arrayStart, arrayEnd + 1)));
        } catch (_) {}
      }

      throw new Error(
        `Could not parse pagination response (HTTP ${response.status}).`
      );
    }

    let firstPage = [];
    try {
      if (typeof records !== "undefined" && Array.isArray(records)) {
        firstPage = records;
      }
    } catch (_) {}

    if (!firstPage.length && Array.isArray(window.records)) {
      firstPage = window.records;
    }

    if (!firstPage.length) {
      throw new Error(
        "The page's records array was not found. Open the seat results list first."
      );
    }

    const totalRows =
      Number(window.totalOfRows) ||
      Number(typeof totalOfRows !== "undefined" ? totalOfRows : 0) ||
      firstPage.length;

    const paginationCookieName =
      (typeof cookieName !== "undefined" && cookieName) ||
      "recsperpageOpenseat";

    const cookieRows = Number(getCookieValue(paginationCookieName));
    const pageSize =
      cookieRows > 0
        ? cookieRows
        : (Number(window.rowsPerPage) > 0 ? Number(window.rowsPerPage) : firstPage.length);

    const endpoint =
      (typeof ajaxActionName !== "undefined" && ajaxActionName) ||
      "sortMatchingRecordsFind.spr";

    let sortColumnValue = "";
    let sortOrderValue = "";

    try {
      if (typeof getSortParams === "function") {
        const sort = getSortParams() || {};
        sortColumnValue = sort.sortColumnParam || "";
        sortOrderValue = sort.sortOrderParam || "";
      }
    } catch (_) {}

    const allById = new Map();
    let rowsExamined = 0;
    let pagesRead = 0;

    function absorb(pageRecords) {
      pagesRead += 1;
      rowsExamined += pageRecords.length;

      for (const record of pageRecords) {
        const created = parseDate(record.CREATE_TIME);
        if (!created || created < cutoff) continue;

        const id = String(record.OPEN_SEAT_ID || "").trim();
        const key = id || JSON.stringify(record);
        if (!allById.has(key)) allById.set(key, record);
      }
    }

    absorb(firstPage);

    // The current result list is expected to be newest-first. Once an entire
    // page is older than the cutoff, later pages can be skipped.
    function pageIsEntirelyOlder(pageRecords) {
      const dated = pageRecords
        .map(r => parseDate(r.CREATE_TIME))
        .filter(Boolean);

      return dated.length > 0 && dated.every(date => date < cutoff);
    }

    if (pageIsEntirelyOlder(firstPage)) {
      return {
        records: Array.from(allById.values()),
        pagesRead,
        rowsExamined,
        totalRows,
        pageSize
      };
    }

    const maxPages = Math.ceil(totalRows / pageSize);

    for (let pageIndex = 1; pageIndex < maxPages; pageIndex += 1) {
      const offset = pageIndex * pageSize;
      const url = new URL(endpoint, window.location.href);

      url.searchParams.set("offSet", String(offset));
      url.searchParams.set("recsPerPageCookieName", paginationCookieName);
      url.searchParams.set("searchType", "OPENSEAT");
      url.searchParams.set("sortColumn", sortColumnValue);
      url.searchParams.set("sortOrder", sortOrderValue);
      url.searchParams.set("_", String(Date.now()));

      const response = await fetch(url.toString(), {
        method: "GET",
        credentials: "include",
        cache: "no-store",
        headers: {
          "X-Requested-With": "XMLHttpRequest",
          "Accept": "application/json, text/javascript, */*; q=0.01"
        }
      });

      if (!response.ok) {
        throw new Error(
          `Pagination request failed at page ${pageIndex + 1}: HTTP ${response.status}`
        );
      }

      const pageRecords = await parseResponse(response);
      if (!pageRecords.length) break;

      absorb(pageRecords);

      if (pageIsEntirelyOlder(pageRecords)) break;

      // Small courtesy delay between page requests.
      await new Promise(resolve => setTimeout(resolve, 250));
    }

    return {
      records: Array.from(allById.values()),
      pagesRead,
      rowsExamined,
      totalRows,
      pageSize
    };
  } catch (error) {
    return { error: error?.message || String(error) };
  }
}

function parseCreateTime(value) {
  if (!value) return null;
  const match = String(value).match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (!match) return null;
  const [, mm, dd, yyyy] = match;
  return new Date(
    `${yyyy}-${mm.padStart(2, "0")}-${dd.padStart(2, "0")}T00:00:00`
  );
}

function stripHtml(value) {
  if (value == null) return "";
  const tmp = document.createElement("div");
  tmp.innerHTML = String(value);
  return (tmp.textContent || tmp.innerText || "")
    .replace(/\u00a0/g, " ")
    .trim();
}

function cleanContact(value) {
  return stripHtml(value).split("/")[0].trim();
}

function mapSeatToRow(record) {
  const row = {};
  CRM_COLUMNS.forEach(column => row[column] = "");

  row["Seat ID"] = stripHtml(record.OPEN_SEAT_ID);
  row["Source"] = "Marketplace";
  row["Client"] = stripHtml(record.CLIENT_NAME);
  row["Role"] = stripHtml(record.OPEN_SEAT_TITLE);
  row["Job Role/Specialty"] = stripHtml(record.JOB_ROLE);
  row["Required Skills"] = stripHtml(record.REQUIRED_SKILLS);
  row["Nice to Have Skills"] = stripHtml(record.NICE_TO_HAVE_SKILLS);
  row["Job Description"] =
    stripHtml(record.PROJECT_DESCRIPTION) ||
    stripHtml(record.POSITION_DESCRIPTION);
  row["Start Date"] = stripHtml(record.START_DATE);
  row["Band Low"] = stripHtml(record.REQUESTED_BAND_LOW);
  row["Band High"] = stripHtml(record.REQUESTED_BAND_HIGH);
  row["Work Location State"] = stripHtml(record.WORK_LOCATION_STATE);
  row["Work Remotely"] = stripHtml(record.WORK_REMOTE);
  row["Status"] = stripHtml(record.STATUS || record.OPEN_SEAT_STATUS);
  row["Service"] =
    stripHtml(record.REQUESTED_SERVICE_AREA) ||
    stripHtml(record.REQUESTED_SERVICE);
  row["Sector"] = stripHtml(record.SECTOR);
  row["Project Contact"] = stripHtml(record.PROJECT_CONTACT);
  row["Project Contact Clean"] = cleanContact(record.PROJECT_CONTACT);
  row["Owner Name"] = stripHtml(record.OWNER_NAME);
  row["Owner Name Clean"] = cleanContact(record.OWNER_NAME);
  row["Contact Email"] =
    stripHtml(record.CONTACT_EMAIL) ||
    stripHtml(record.OWNER_EMAIL) ||
    stripHtml(record.PROJECT_CONTACT_EMAIL);
  row["Date Added"] = stripHtml(record.CREATE_TIME);

  return row;
}

function csvCell(value) {
  const text = value == null ? "" : String(value);
  return `"${text.replace(/"/g, '""')}"`;
}

function buildCsv(records) {
  const header = CRM_COLUMNS.map(csvCell).join(",");
  const rows = records.map(record => {
    const row = mapSeatToRow(record);
    return CRM_COLUMNS.map(column => csvCell(row[column])).join(",");
  });
  return [header, ...rows].join("\r\n");
}

function downloadCsv(csv, filename) {
  const blob = new Blob(["\uFEFF" + csv], {
    type: "text/csv;charset=utf-8;"
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}
