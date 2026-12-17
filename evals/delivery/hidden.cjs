const { app, BrowserWindow } = require("electron");
app.setPath("userData", process.env.GATES);
app.whenReady().then(() => {
  const w = new BrowserWindow({
    show: false,
    width: 1320,
    height: 920,
    webPreferences: { backgroundThrottling: false },
  });
  w.loadFile(process.env.HTML, { query: { baseUrl: process.env.BASE, token: process.env.TEST_TOKEN } });
});
