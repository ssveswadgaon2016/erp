const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const { rateLimit } = require('express-rate-limit');
const compression = require('compression');
const mongoSanitize = require('express-mongo-sanitize');
const mongoose = require('mongoose');

const authRoutes = require('./routes/auth.routes');
const classRoutes = require('./routes/class.routes');
const subjectRoutes = require('./routes/subject.routes');
const assignmentRoutes = require('./routes/assignment.routes');
const attendanceRoutes = require('./routes/attendance.routes');
const feeRoutes = require('./routes/fee.routes');
const paymentRoutes = require('./routes/payment.routes');
const expenseRoutes = require('./routes/expense.routes');
const documentRoutes = require('./routes/document.routes');
const noticeRoutes = require('./routes/notice.routes');
const examRoutes = require('./routes/exam.routes');
const timetableRoutes = require('./routes/timetable.routes');
const dashboardRoutes = require('./routes/dashboard.routes');
const markRoutes = require('./routes/mark.routes');
const homeworkRoutes = require('./routes/homework.routes');
const studentRoutes = require('./routes/student.routes');
const staffRoutes = require('./routes/staff.routes');
const settingRoutes = require('./routes/setting.routes');
const academicRoutes = require('./routes/academic.routes');
const classFeeRoutes = require('./routes/classFee.routes');
const oldFeesRoutes = require('./routes/oldFees.routes');
const promotionRoutes = require('./routes/promotion.routes');
const notFoundHandler = require('./middleware/notFound.middleware');
const errorHandler = require('./middleware/errorHandler.middleware');

const app = express();

const isProduction = process.env.NODE_ENV === 'production';

if (process.env.TRUST_PROXY === 'true') {
	app.set('trust proxy', 1);
}

app.disable('x-powered-by');

// Global middlewares.
const normalizeOrigin = (origin) => String(origin || '').trim().replace(/\/+$/, '');

const getAllowedOrigins = () => {
	const raw = process.env.CORS_ORIGIN !== undefined
		? process.env.CORS_ORIGIN
		: (isProduction ? '' : 'http://localhost:5173');

	return raw
		.split(',')
		.map(normalizeOrigin)
		.filter(Boolean);
};

const globalWindowMinutes = Number(process.env.RATE_LIMIT_WINDOW_MINUTES || 15);
const globalMaxRequests = Number(process.env.RATE_LIMIT_MAX || 300);
const authWindowMinutes = Number(process.env.AUTH_RATE_LIMIT_WINDOW_MINUTES || 15);
const authMaxRequests = Number(process.env.AUTH_RATE_LIMIT_MAX || 20);
const bodyLimitMb = Number(process.env.BODY_LIMIT_MB || 8);

const globalLimiter = rateLimit({
	windowMs: globalWindowMinutes * 60 * 1000,
	max: globalMaxRequests,
	standardHeaders: true,
	legacyHeaders: false,
	message: {
		success: false,
		message: 'Too many requests. Please try again later.',
		data: null,
	},
});

const authLimiter = rateLimit({
	windowMs: authWindowMinutes * 60 * 1000,
	max: authMaxRequests,
	skipSuccessfulRequests: true,
	standardHeaders: true,
	legacyHeaders: false,
	message: {
		success: false,
		message: 'Too many login attempts. Please try again later.',
		data: null,
	},
});

app.use(
	helmet({
		crossOriginResourcePolicy: false,
	})
);

if (process.env.NODE_ENV !== 'test') {
	app.use(morgan(isProduction ? 'combined' : 'dev'));
}

app.use(cors({
	origin(origin, callback) {
		if (!origin) {
			return callback(null, true);
		}

		const normalizedOrigin = normalizeOrigin(origin);
		const allowedOrigins = getAllowedOrigins();

		if (allowedOrigins.includes(normalizedOrigin)) {
			return callback(null, true);
		}

		const error = new Error('Not allowed by CORS');
		error.statusCode = 403;
		return callback(error);
	},
	credentials: true,
}));
app.use(express.json({ limit: `${bodyLimitMb}mb` }));
app.use(express.urlencoded({ extended: true, limit: `${bodyLimitMb}mb` }));

// Express 5 compatibility: req.query is getter-only, so sanitize in place instead of reassigning.
app.use((req, _res, next) => {
	if (req.body && typeof req.body === 'object') {
		mongoSanitize.sanitize(req.body);
	}
	if (req.params && typeof req.params === 'object') {
		mongoSanitize.sanitize(req.params);
	}
	if (req.query && typeof req.query === 'object') {
		mongoSanitize.sanitize(req.query);
	}
	return next();
});

// Production hardening: compress payloads
app.use(compression());

app.use('/api', globalLimiter);
app.use('/api/auth/login', authLimiter);
app.use('/api/auth/register', authLimiter);

// Basic health route (preserves HTTP 200 for liveness while reporting MongoDB readiness).
app.get('/api/health', (req, res) => {
	return res.status(200).json({
		message: 'API working',
		dbReady: Boolean(mongoose && mongoose.connection && mongoose.connection.readyState === 1),
		uptime: process.uptime(),
	});
});
app.use('/api/auth', authRoutes);
app.use('/api/classes', classRoutes);
app.use('/api/subjects', subjectRoutes);
app.use('/api/assignments', assignmentRoutes);
app.use('/api/attendance', attendanceRoutes);
app.use('/api/fees', feeRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/expenses', expenseRoutes);
app.use('/api/documents', documentRoutes);
app.use('/api/notices', noticeRoutes);
app.use('/api/exams', examRoutes);
app.use('/api/timetable', timetableRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/marks', markRoutes);
app.use('/api/homework', homeworkRoutes);
app.use('/api/students', studentRoutes);
app.use('/api/staff', staffRoutes);
app.use('/api/settings', settingRoutes);
app.use('/api/academic', academicRoutes);
app.use('/api/class-fees', classFeeRoutes);
app.use('/api/old-fees', oldFeesRoutes);
app.use('/api/promotions', promotionRoutes);

// Error handling middlewares should stay at the end.
app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;
