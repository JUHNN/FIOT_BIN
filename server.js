const express = require('express');
const bodyParser = require('body-parser');
const app = express();
const PORT = 5001;


// Middleware
app.use(bodyParser.json());
app.set('view engine', 'ejs');

// Temporary storage (In a real app, use a database like MongoDB or MySQL)
let binData = {
    1: { fullness: 0, lastUpdate: "Never" }
};

// Valid Bin IDs (Authentication logic)
const authorizedBins = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];

// ENDPOINT: Arduino sends data here
app.post('/data', (req, res) => {
    const { binID, fullness, initialDistance } = req.body;

    // Authentication check
    if (!authorizedBins.includes(binID)) {
        console.log(`Rejected unauthorized Bin ID: ${binID}`);
        return res.status(401).send("Unauthorized Bin ID");
    }

    // Update data store
    binData[binID] = {
        fullness: fullness,
        initialDistance: initialDistance,
        lastUpdate: new Date().toLocaleTimeString('en-SG') // Singapore Time
    };

    console.log(`Update from Bin ${binID}: ${fullness}% full`);
    res.status(200).send("Data received successfully");
});

// ROUTE: Website Dashboard
app.get('/', (req, res) => {
    res.render('index', { bins: binData });
});

app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
    console.log(`Arduino should point to: http://YOUR_PC_IP:${PORT}/data`);
});