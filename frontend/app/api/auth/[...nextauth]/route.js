import NextAuth from "next-auth";
import GoogleProvider from "next-auth/providers/google";
import CredentialsProvider from "next-auth/providers/credentials";

const backendUrl = process.env.BACKEND_URL || "http://localhost:4000";

function bridge(path, data, token) {
  return fetch(backendUrl + "/api/auth/" + path, {
    method: "POST", cache: "no-store", signal: AbortSignal.timeout(5000),
    headers: { "Content-Type": "application/json", "x-auth-bridge-secret": process.env.AUTH_BRIDGE_SECRET || "",
      ...(token ? { Authorization: "Bearer " + token } : {}) },
    ...(data ? { body: JSON.stringify(data) } : {}),
  });
}

function assignProfile(token, user) {
  token.userId = user.id;
  token.username = user.username;
  token.provider = user.provider;
  token.name = user.name || user.username;
  token.displayName = user.displayName || token.name;
  token.image = user.image || null;
}

const authOptions = {
  session: { strategy: "jwt", maxAge: 60 * 60 * 24 * 7 },
  jwt: { maxAge: 60 * 60 * 24 * 7 },
  providers: [
    ...(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
      ? [GoogleProvider({
          clientId: process.env.GOOGLE_CLIENT_ID,
          clientSecret: process.env.GOOGLE_CLIENT_SECRET,
        })]
      : []),
    CredentialsProvider({
      name: "Username and Password",
      credentials: {
        username: { label: "Username", type: "text" },
        password: { label: "Password", type: "password" },
      },
      async authorize(credentials) {
        if (!credentials?.username || !credentials?.password) return null;
        if ((process.env.AUTH_BRIDGE_SECRET || "").length < 32) throw new Error("Authentication service unavailable.");
        const response = await bridge("login", { username: credentials.username, password: credentials.password });
        if (!response.ok) return null;
        const data = await response.json();
        return { ...data.user, authToken: data.authToken };
      },
    }),
  ],
  callbacks: {
    async jwt({ token, user, account, profile, trigger }) {
      let renewed = false;
      if (user?.authToken) {
        token.backendSession = user.authToken;
        assignProfile(token, user);
        renewed = true;
      }
      if (account?.provider === "google") {
        if (!profile?.sub || profile.email_verified !== true) throw new Error("Google account verification is required.");
        const response = await bridge("google", { providerAccountId: profile.sub, email: profile.email,
          emailVerified: profile.email_verified, name: profile.name, image: profile.picture });
        if (!response.ok) throw new Error("Could not complete Google sign-in.");
        const data = await response.json();
        token.backendSession = data.authToken;
        assignProfile(token, data.user);
        renewed = true;
      }
      const credential = token.backendSession || token.backendToken;
      delete token.backendToken;
      if (!credential) return token;
      token.backendSession = credential;
      const now = Math.floor(Date.now() / 1000);
      try {
        const response = await bridge("_exchange", null, credential);
        if (response.status === 401) {
          if (renewed) throw new Error("Session exchange failed.");
          return {};
        } else if (response.ok) {
          const data = await response.json();
          token.backendSession = data.sessionToken || credential;
          if (renewed || !token.accessToken || token.accessUntil < now + 120) {
            token.accessToken = data.accessToken;
            token.accessUntil = data.expiresAt;
          }
          if (renewed || trigger === "update" || !token.provider) assignProfile(token, data.user);
        } else if (renewed) throw new Error("Session exchange failed.");
      } catch {
        if (renewed) throw new Error("Authentication service unavailable.");
      }
      return token;
    },
    session({ session, token }) {
      // NextAuth treats an empty session response as signed out.
      if (!token.userId || !token.backendSession) return {};
      if (session.user) {
        session.user.id = token.userId;
        session.user.username = token.username;
        session.user.provider = token.provider;
        session.user.name = token.displayName || token.name || token.username;
        session.user.displayName = session.user.name;
        session.user.image = token.image || null;
      }
      if (token.accessUntil > Math.floor(Date.now() / 1000)) session.backendToken = token.accessToken;
      return session;
    },
  },
  events: {
    async signOut({ token }) {
      const credential = token?.backendSession || token?.backendToken;
      if (!credential) return;
      const response = await bridge("_revoke", null, credential);
      if (!response.ok) throw new Error("Could not revoke the backend session.");
    },
  },
  pages: { signIn: "/login" },
  secret: process.env.NEXTAUTH_SECRET,
};

const handler = NextAuth(authOptions);
export { handler as GET, handler as POST };
