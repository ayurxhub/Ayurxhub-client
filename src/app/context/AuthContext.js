"use client";

import {
    createContext,
    useContext,
    useState,
    useEffect,
    useRef,
    useCallback,
    useMemo,
} from "react";
import axios from "axios";

const AuthContext = createContext(null);

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:5000/api";

// ─── Single-flight refresh ─────────────────────────────────────────────────
// Ensures only one /auth/refresh request is ever in-flight at a time within
// this tab. Refresh tokens rotate on every use, so two simultaneous callers
// (interceptor + interval) racing on the same token causes a real 401 for
// whichever one loses.
let refreshInFlight = null;

const sharedRefresh = () => {
    if (!refreshInFlight) {
        refreshInFlight = axios
            .post(`${API}/auth/refresh`, {}, { withCredentials: true, timeout: 20000 })
            .finally(() => {
                refreshInFlight = null;
            });
    }
    return refreshInFlight;
};

// ─── Retry helper ─────────────────────────────────────────────────────────
const withRetry = async (fn, attempts = 3, delayMs = 2000) => {
    let lastError;
    for (let i = 0; i < attempts; i++) {
        try {
            return await fn();
        } catch (err) {
            lastError = err;
            const status = err?.response?.status;
            if (status === 401 || status === 403) throw err;
            if (i < attempts - 1) {
                await new Promise(r => setTimeout(r, delayMs * Math.pow(2, i)));
            }
        }
    }
    throw lastError;
};

export function AuthProvider({ children }) {
    const [user, setUser] = useState(null);
    const [loading, setLoading] = useState(true);

    const accessTokenRef = useRef(null);
    const intervalRef = useRef(null);

    const setSession = useCallback((token, userData) => {
        accessTokenRef.current = token;
        setUser(userData);
    }, []);

    const authAxios = useMemo(() => {
        const instance = axios.create({
            baseURL: API,
            withCredentials: true,
        });

        instance.interceptors.request.use((config) => {
            if (accessTokenRef.current) {
                config.headers.Authorization = `Bearer ${accessTokenRef.current}`;
            }
            return config;
        });

        instance.interceptors.response.use(
            (res) => res,
            async (error) => {
                const original = error.config;

                if (error.response?.status === 401 && original && !original._retry) {
                    original._retry = true;

                    try {
                        const res = await withRetry(() => sharedRefresh());

                        accessTokenRef.current = res.data.accessToken;
                        original.headers = original.headers || {};
                        original.headers.Authorization = `Bearer ${res.data.accessToken}`;

                        return instance(original);
                    } catch {
                        accessTokenRef.current = null;
                        setUser(null);
                    }
                }

                return Promise.reject(error);
            }
        );

        return instance;
    }, []);

    const logout = useCallback(async () => {
        try {
            await authAxios.post("/auth/logout");
        } catch { }

        accessTokenRef.current = null;
        setUser(null);

        if (intervalRef.current) {
            clearInterval(intervalRef.current);
            intervalRef.current = null;
        }
    }, [authAxios]);

    // ── On mount: restore session from the HttpOnly refresh-token cookie ──────
    useEffect(() => {
        const initAuth = async () => {
            const refreshWithColdStartTolerance = async () => {
                const TIMEOUT = 90_000;
                const start = Date.now();
                let delay = 2000;
                let lastError;

                while (Date.now() - start < TIMEOUT) {
                    try {
                        return await sharedRefresh();
                    } catch (err) {
                        lastError = err;
                        const status = err?.response?.status;
                        if (status === 401 || status === 403) throw err;
                        const remaining = TIMEOUT - (Date.now() - start);
                        if (remaining > delay) {
                            await new Promise(r => setTimeout(r, delay));
                            delay = Math.min(delay * 2, 15000);
                        } else {
                            break;
                        }
                    }
                }
                throw lastError;
            };

            try {
                const res = await refreshWithColdStartTolerance();

                accessTokenRef.current = res.data.accessToken;

                if (res.data.user) {
                    setUser(res.data.user);
                } else {
                    const me = await axios.get(`${API}/auth/me`, {
                        headers: { Authorization: `Bearer ${res.data.accessToken}` },
                    });
                    setUser(me.data.user);
                }
            } catch {
                setUser(null);
            } finally {
                setLoading(false);
            }
        };

        initAuth();
    }, []);

    // ── Proactive token refresh interval ──────────────────────────────────────
    useEffect(() => {
        if (!user) {
            if (intervalRef.current) {
                clearInterval(intervalRef.current);
                intervalRef.current = null;
            }
            return;
        }

        // Jitter (±90s) so concurrent users' 12-minute timers don't all fire
        // in the same instant and hammer the free-tier DB simultaneously.
        const BASE_INTERVAL = 12 * 60 * 1000;
        const JITTER = 90 * 1000;
        const intervalDelay = BASE_INTERVAL + (Math.random() * JITTER * 2 - JITTER);

        intervalRef.current = setInterval(async () => {
            try {
                // Wider retry budget (5 attempts, up to ~78s) — free-tier DB
                // can be genuinely slow under load, not just briefly down.
                const res = await withRetry(
                    () => sharedRefresh(),
                    5,
                    3000
                );
                accessTokenRef.current = res.data.accessToken;
                if (res.data.user) setUser(res.data.user);
            } catch {
                await logout();
            }
        }, intervalDelay);

        return () => {
            if (intervalRef.current) {
                clearInterval(intervalRef.current);
                intervalRef.current = null;
            }
        };
    }, [user, logout]);

    const register = async (name, email, password, role = "student") => {
        const res = await axios.post(
            `${API}/auth/register`,
            { name, email, password, role },
            { withCredentials: true }
        );

        setSession(res.data.accessToken, res.data.user);
        return res.data.user;
    };

    const login = async (email, password) => {
        const res = await axios.post(
            `${API}/auth/login`,
            { email, password },
            { withCredentials: true }
        );

        setSession(res.data.accessToken, res.data.user);
        return res.data.user;
    };

    const loginWithGoogle = async (idToken, role = null) => {
        const payload = { idToken };
        if (role) payload.role = role;

        const res = await axios.post(`${API}/auth/google`, payload, {
            withCredentials: true,
        });

        setSession(res.data.accessToken, res.data.user);
        return res.data.user;
    };

    return (
        <AuthContext.Provider
            value={{
                user,
                setUser,
                loading,
                register,
                login,
                loginWithGoogle,
                logout,
                authAxios,
                accessTokenRef,
            }}
        >
            {children}
        </AuthContext.Provider>
    );
}

export function useAuth() {
    const ctx = useContext(AuthContext);

    if (!ctx) {
        throw new Error("useAuth must be used inside AuthProvider");
    }

    return ctx;
}