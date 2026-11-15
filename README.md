# 🌿 The Plant Park
### Full-Stack E-Commerce Platform for Plants and Gardening Products

The Plant Park is a full-stack e-commerce web application designed to provide customers with an online platform to explore and purchase plants and gardening products.

The application provides a responsive shopping experience with product catalogues, customer authentication, shopping cart, favorites, order management, promotional pricing and online payment integration.

---

## 📌 Project Overview

| Detail | Information |
|---|---|
| Project Name | The Plant Park |
| Project Type | Full-Stack E-Commerce Web Application |
| Domain | Plants and Gardening Products |
| Frontend | React.js, Vite |
| Backend | Node.js, Express.js |
| Database | PostgreSQL |
| Payment Gateway | Razorpay |
| Email Service | Resend |
| Repository | https://github.com/akshayjoshi252075-rgb/02_the_plant_park |
| Project Format | Individual Project |

## 🎯 Project Objectives

- Develop a complete full-stack e-commerce application.
- Provide customers with an easy-to-use online shopping experience.
- Organize plants and gardening products into categories.
- Implement secure customer authentication.
- Provide shopping cart and favorites functionality.
- Manage orders and product inventory.
- Integrate secure online payments through Razorpay.
- Implement promotional pricing and shipping rules.
- Build a responsive frontend for different screen sizes.
- Develop RESTful APIs using Node.js and Express.js.

## ✨ Key Features

### 1. Product Catalogue

- Browse plants and gardening products.
- View product names, descriptions, prices and images.
- Explore products through category-based pages.
- View available product information.
- Search and browse products.

### 2. Product Categories

The application organizes products into the following categories:

- Indoor Plants
- Tropical Plants
- Succulents
- Flowering Plants
- Plant Pots
- Seeds
- Soil
- Fertilisers
- Garden Tools
- Watering
- Pest Control
- Gardening Decor

### 3. Customer Authentication

- Customer registration and login.
- Email-based OTP authentication.
- OTP delivery through Resend.
- Passwordless authentication workflow.
- JWT-based authentication for protected APIs.

Phone-based OTP authentication through an SMS provider is planned as a future enhancement.

### 4. Shopping Cart

- Add products to the shopping cart.
- View cart items.
- Update product quantities.
- Remove products from the cart.
- Calculate order totals.
- Access protected cart functionality.

### 5. Favorites

- Add products to favorites.
- View saved products.
- Manage favorite products.

### 6. Checkout and Order Management

- Review cart items before checkout.
- Calculate applicable discounts and shipping charges.
- Create orders.
- Initiate online payment.
- Verify payment details on the backend.
- Maintain order and payment information.
- Track order status through available order records.

### 7. Razorpay Payment Integration

The application integrates Razorpay for online payments.

Payment workflow:

1. Customer proceeds to checkout.
2. Backend creates a Razorpay order.
3. Frontend opens the Razorpay checkout interface.
4. Customer completes payment.
5. Payment details are returned to the application.
6. Backend verifies the payment signature.
7. Order payment status is updated after successful verification.

### 8. Promotional Pricing

The application supports promotional pricing rules:

| Promotion | Condition |
|---|---|
| Plant Bundle Offer | Buy any 4 eligible plants for ₹1,199 |
| Additional Discount | 10% off eligible orders above ₹1,499 |
| Free Shipping | Orders above ₹499 |
| Shipping Charge | ₹49 for eligible orders of ₹499 or below |

Promotional pricing is calculated according to the application's checkout and pricing logic.

### 9. Gardening Information

The application includes product information and gardening guidance for supported products, including plant-care and gardening-tool information.

### 10. Responsive User Interface

- Responsive layouts.
- Category navigation.
- Product cards.
- Promotional sections.
- Product information interfaces.
- Mobile-friendly shopping experience.

---

## 🛠️ Technology Stack

### Frontend

| Technology | Purpose |
|---|---|
| React.js | User interface |
| Vite | Frontend development and build tool |
| JavaScript | Application logic |
| HTML5 | Page structure |
| CSS3 | Styling and responsive layouts |
| React Router | Client-side navigation |

### Backend

| Technology | Purpose |
|---|---|
| Node.js | JavaScript runtime |
| Express.js | Backend framework |
| PostgreSQL | Relational database |
| pg | PostgreSQL database connectivity |
| bcryptjs | Password and credential hashing |
| JSON Web Token | Authentication |
| Razorpay | Payment integration |
| Resend | Email delivery |
| Helmet | HTTP security headers |
| express-rate-limit | API rate limiting |
| CORS | Cross-origin resource sharing |
| dotenv | Environment configuration |

### Development and Deployment Tools

- Visual Studio Code
- Git and GitHub
- Thunder Client
- pgAdmin
- Vercel
- Render

---

## 🏗️ Application Architecture

The Plant Park follows a client-server architecture.

```text
              CUSTOMER
                  |
                  v
       REACT + VITE FRONTEND
                  |
                  | HTTP / REST API
                  v
        NODE.JS + EXPRESS
                  |
        +---------+---------+
        |         |         |
        v         v         v
    PostgreSQL  Razorpay  Resend
     Database   Payments  Email OTP
```

### Frontend Responsibilities

- Display application pages.
- Handle user interactions.
- Display product catalogues.
- Manage shopping interfaces.
- Communicate with backend APIs.
- Handle checkout and payment interactions.

### Backend Responsibilities

- Provide REST API endpoints.
- Authenticate customers.
- Manage products and categories.
- Process cart and favorites operations.
- Create and manage orders.
- Calculate pricing and discounts.
- Verify payment transactions.
- Communicate with external services.

### Database Responsibilities

- Store customer information.
- Maintain product catalogues.
- Manage categories.
- Store cart and favorites data.
- Maintain order and payment records.
- Support inventory management.

---

## 🗄️ Database Design

The application uses PostgreSQL as its relational database.

Database responsibilities include:

- Customer account management.
- Product information.
- Category management.
- Shopping cart records.
- Favorites records.
- Order management.
- Payment information.
- Inventory management.
- Administrative permissions and related records.

Database schema changes are managed through SQL migration files.

The database structure is maintained separately from the frontend and backend application code.

---

## 🔌 API Structure

The backend exposes RESTful API endpoints.

The main API route groups include:

| API Route | Purpose |
|---|---|
| `/api/health` | Backend and database health |
| `/api/plants` | Product catalogue |
| `/api/categories` | Product categories |
| `/api/auth` | Customer authentication |
| `/api/cart` | Shopping cart |
| `/api/favorites` | Favorite products |
| `/api/orders` | Order management |
| `/api/payments` | Payment operations |

The API uses JSON for request and response data.

Protected endpoints require valid authentication where applicable.

---

## 🔐 Security Implementation

Security measures implemented in the application include:

- JWT-based authentication.
- Secure password and credential hashing using bcryptjs.
- OTP-based authentication workflow.
- OTP expiration and attempt restrictions.
- API rate limiting.
- HTTP security headers through Helmet.
- CORS configuration.
- Backend-side payment signature verification.
- Environment variables for sensitive configuration.
- Database constraints and validation.
- Protected API routes.

**Important:** Production credentials, API secrets, database passwords and private environment files must never be committed to GitHub.

---

## ⚙️ Installation and Local Setup

Follow these instructions to run the application locally.

### Prerequisites

Install the following software:

- Node.js
- npm
- PostgreSQL
- Git
- Visual Studio Code (recommended)

### 1. Clone the Repository

```bash
git clone https://github.com/akshayjoshi252075-rgb/02_the_plant_park.git
```

```bash
cd 02_the_plant_park
```

### 2. Install Backend Dependencies

```bash
cd backend
npm install
```

### 3. Configure Backend Environment Variables

Create a `.env` file inside the `backend` directory.

Example:

```env
PORT=5000

DB_HOST=localhost
DB_PORT=5432
DB_NAME=plant_park
DB_USER=postgres
DB_PASSWORD=your_database_password

JWT_SECRET=your_jwt_secret

RESEND_API_KEY=your_resend_api_key

RAZORPAY_KEY_ID=your_razorpay_key_id
RAZORPAY_KEY_SECRET=your_razorpay_key_secret
```

Use the actual database configuration and credentials provided for your environment.

If using a hosted PostgreSQL database, configure `DATABASE_URL` according to the backend database configuration.

### 4. Configure the Frontend

Open a separate terminal and navigate to the frontend directory.

```bash
cd frontend
npm install
```

Create a `.env` file inside the `frontend` directory.

Example:

```env
VITE_API_URL=http://localhost:5000
VITE_RAZORPAY_KEY_ID=your_razorpay_key_id
```

Use the environment variable names expected by the application.

### 5. Start the Backend

From the backend directory:

```bash
npm run dev
```

If the project does not provide a development script, use its configured start script.

### 6. Start the Frontend

From the frontend directory:

```bash
npm run dev
```

### 7. Open the Application

The default local development URLs are:

Frontend:

```text
http://localhost:5173
```

Backend:

```text
http://localhost:5000
```

Backend health check:

```text
http://localhost:5000/api/health
```

---

## 🧪 Testing and Build Verification

Run frontend linting:

```bash
npm --prefix frontend run lint
```

Build the frontend:

```bash
npm --prefix frontend run build
```

Run backend tests:

```bash
npm --prefix backend test
```

The backend test command requires the corresponding test script to be configured in `backend/package.json`.

---

## 🚀 Deployment

The application is designed to support separate frontend and backend deployments.

### Frontend Deployment

The React/Vite frontend can be deployed using Vercel.

Typical build configuration:

| Setting | Value |
|---|---|
| Framework | Vite |
| Root Directory | `frontend` |
| Build Command | `npm run build` |
| Output Directory | `dist` |

Configure the frontend environment variables in the hosting dashboard.

### Backend Deployment

The Node.js/Express backend can be deployed using Render.

Typical configuration:

| Setting | Value |
|---|---|
| Runtime | Node.js |
| Root Directory | `backend` |
| Build Command | `npm install` |
| Start Command | `npm start` |

Configure the backend environment variables in the hosting dashboard.

### Database Deployment

The application uses PostgreSQL.

The backend must be configured with the appropriate hosted database connection details.

### External Services

The application integrates:

- Razorpay for payment processing.
- Resend for email delivery.

These services require valid credentials and appropriate account configuration.

---

## 📁 Project Structure

```text
02_the_plant_park/
│
├── backend/
│   ├── config/
│   ├── middleware/
│   ├── routes/
│   ├── scripts/
│   ├── tests/
│   ├── server.js
│   ├── package.json
│   └── ...
│
├── frontend/
│   ├── public/
│   │   ├── category-banners/
│   │   └── images/
│   │
│   ├── src/
│   │   ├── components/
│   │   ├── pages/
│   │   ├── services/
│   │   ├── App.jsx
│   │   ├── App.css
│   │   └── ...
│   │
│   ├── index.html
│   ├── package.json
│   └── vite.config.js
│
├── Database/
│   └── migrations/
│
├── .gitignore
└── README.md
```

The tree represents the main application areas; individual files and folders may vary as development continues.

---

## 🔮 Future Enhancements

Potential future improvements include:

- SMS-based OTP authentication.
- Expanded administrative dashboard.
- Product reviews and ratings.
- Advanced order tracking.
- Improved inventory management.
- Personalized product recommendations.
- More gardening guides and educational content.
- Sales analytics and reporting.
- Progressive Web App (PWA) support.
- Additional customer experience improvements.

---

## 🌱 Project Vision

The vision of The Plant Park is to make buying plants and gardening products easier through a convenient digital shopping experience.

The project combines full-stack web development, database management, authentication, payment integration and e-commerce functionality in one application.

It also provides an opportunity to apply practical software engineering concepts to a real-world business use case.

---

## 👨‍💻 Project Information

**Project:** The Plant Park

**Category:** Full-Stack Web Development

**Frontend:** React.js and Vite

**Backend:** Node.js and Express.js

**Database:** PostgreSQL

**Payment Integration:** Razorpay

**Email Integration:** Resend

**GitHub Repository:**

https://github.com/akshayjoshi252075-rgb/02_the_plant_park

---

## 📄 License

No open-source license has been specified for this repository yet. All rights remain with the project owner unless a license is added.

---

## 🙏 Acknowledgement

Developed as a full-stack e-commerce project focused on plants and gardening products.

**The Plant Park — Grow More. Live Greener. 🌿**
