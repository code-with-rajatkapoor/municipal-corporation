# App screenshots

These PNG files are current screenshots of the Municipal Citizen Portal, taken at 390 px width (phone size). They show the real pages with real data from the API.

| File | Screen |
| --- | --- |
| `01-home.png` | Citizen dashboard with recent complaints |
| `02-new-complaint.png` | New complaint form |
| `03-my-complaints.png` | My Complaints list |
| `04-track-resolved.png` | Complaint tracking window on a resolved complaint |
| `05-officer.png` | Officer screen with the complaint list |
| `06-officer-detail.png` | Officer complaint window with evidence and status change |
| `07-admin.png` | Admin screen with counts and the complaint list |

The images were taken with test data (three complaints). The app now shows real data, so your own numbers will differ.

## How to take new screenshots

1. Start the backend: `cd municipal-backend && npm install && npm start`. It runs on port 4000.
2. Serve `index.html` on port 3000, for example with `npx serve . -l 3000`, and open it in a browser.
3. Add a little test data: register a citizen, log in, and submit two or three complaints. Change one to In Progress and one to Resolved as the officer.
4. Set the browser to phone width: 390 px wide. In Chrome, open DevTools and choose a phone size, or resize the window.
5. Take a full-page screenshot of each screen (DevTools menu → "Capture full size screenshot"). Use plain names that follow the table above.
6. Put the PNG files in this folder and replace the old ones.

The two window screens (`04` and `06`) are taller shots so the whole window fits.

Do not commit the test data. The database and uploads are ignored by git.
