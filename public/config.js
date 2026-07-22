// Frontend and backend now deploy together from one Vercel project, so the
// API lives on the same origin as this page -- an empty string means
// requests go to "/api/..." relative to wherever this is hosted, no CORS
// needed. Only set this to a full URL if you're running the backend
// somewhere separate (e.g. testing frontend and backend on two different
// local ports).
const API_BASE_URL = "";
