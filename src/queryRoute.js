const fs = require("fs");
const path = require("path");

const GRAPH_PATH = path.resolve(__dirname, "../data/metro_adjacency.json");
const EARTH_RADIUS_METERS = 6371000;
let cachedGraph = null;

function normalizeName(name) {
  return String(name || "").trim();
}

function haversineMeters([lon1, lat1], [lon2, lat2]) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const rLat1 = toRad(lat1);
  const rLat2 = toRad(lat2);

  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rLat1) * Math.cos(rLat2) * Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_METERS * c;
}

function loadGraph() {
  if (cachedGraph) return cachedGraph;
  const raw = fs.readFileSync(GRAPH_PATH, "utf8");
  cachedGraph = JSON.parse(raw);
  return cachedGraph;
}

function findStationIdByName(graph, stationName) {
  const name = normalizeName(stationName);
  if (!name) return "";
  return graph.stationNameToId[name] || "";
}

function reconstructPath(parentByNode, endId) {
  const path = [];
  let current = endId;
  while (current) {
    path.push(current);
    current = parentByNode[current] || "";
  }
  return path.reverse();
}

function buildPathStations(graph, nodePath) {
  return nodePath.map((id) => {
    const station = graph.stations[id];
    return {
      stationId: id,
      stationName: station.stationName,
      lineNames: station.lineNames,
      location: station.location
    };
  });
}

function calcTransfers(graph, nodePath) {
  if (nodePath.length < 2) return { transfers: 0, lineSequence: [] };
  let previousLine = null;
  let transfers = 0;
  const lineSequence = [];

  for (let i = 0; i < nodePath.length - 1; i += 1) {
    const fromId = nodePath[i];
    const toId = nodePath[i + 1];
    const edges = graph.adjacency[fromId] || [];
    const edge = edges.find((item) => item.to === toId);
    if (!edge) continue;
    lineSequence.push(edge.lineKey);
    if (previousLine && previousLine !== edge.lineKey) transfers += 1;
    previousLine = edge.lineKey;
  }

  return { transfers, lineSequence };
}

function aStarRoute(graph, originId, destinationId) {
  const open = new Set([originId]);
  const cameFrom = {};
  const gScore = { [originId]: 0 };
  const fScore = {
    [originId]: haversineMeters(
      graph.stations[originId].location,
      graph.stations[destinationId].location
    )
  };

  while (open.size > 0) {
    let current = null;
    let currentF = Infinity;
    for (const node of open) {
      const score = fScore[node] ?? Infinity;
      if (score < currentF) {
        currentF = score;
        current = node;
      }
    }

    if (!current) break;
    if (current === destinationId) return reconstructPath(cameFrom, current);
    open.delete(current);

    const neighbors = graph.adjacency[current] || [];
    for (const edge of neighbors) {
      const tentativeG = (gScore[current] ?? Infinity) + edge.distance;
      if (tentativeG < (gScore[edge.to] ?? Infinity)) {
        cameFrom[edge.to] = current;
        gScore[edge.to] = tentativeG;
        fScore[edge.to] =
          tentativeG +
          haversineMeters(
            graph.stations[edge.to].location,
            graph.stations[destinationId].location
          );
        open.add(edge.to);
      }
    }
  }

  return [];
}

function buildTransferGraph(graph) {
  const transferAdj = {};
  const stationIds = Object.keys(graph.stations);
  for (const id of stationIds) transferAdj[id] = [];

  for (const fromId of Object.keys(graph.adjacency)) {
    const grouped = new Map();
    const edges = graph.adjacency[fromId] || [];
    for (const edge of edges) {
      if (!grouped.has(edge.to)) grouped.set(edge.to, []);
      grouped.get(edge.to).push(edge.lineKey);
    }

    for (const [toId, lines] of grouped.entries()) {
      transferAdj[fromId].push({ to: toId, lines: Array.from(new Set(lines)) });
    }
  }

  return transferAdj;
}

function minTransferRoute(graph, originId, destinationId) {
  const transferAdj = buildTransferGraph(graph);
  const deque = [{ node: originId, line: "" }];
  const best = { [`${originId}|`]: { transfers: 0, steps: 0 } };
  const parent = {};

  while (deque.length > 0) {
    const state = deque.shift();
    const stateKey = `${state.node}|${state.line}`;
    const base = best[stateKey];
    if (!base) continue;

    const neighbors = transferAdj[state.node] || [];
    for (const next of neighbors) {
      for (const lineKey of next.lines) {
        const switchCost = state.line && state.line !== lineKey ? 1 : 0;
        const nextTransfers = base.transfers + switchCost;
        const nextSteps = base.steps + 1;
        const nextKey = `${next.to}|${lineKey}`;
        const old = best[nextKey];
        const shouldUpdate =
          !old ||
          nextTransfers < old.transfers ||
          (nextTransfers === old.transfers && nextSteps < old.steps);
        if (!shouldUpdate) continue;

        best[nextKey] = { transfers: nextTransfers, steps: nextSteps };
        parent[nextKey] = stateKey;
        const nextState = { node: next.to, line: lineKey };
        if (switchCost === 0) {
          deque.unshift(nextState);
        } else {
          deque.push(nextState);
        }
      }
    }
  }

  let targetKey = "";
  for (const key of Object.keys(best)) {
    const [node] = key.split("|");
    if (node !== destinationId) continue;
    if (!targetKey) {
      targetKey = key;
      continue;
    }
    const cur = best[key];
    const old = best[targetKey];
    if (
      cur.transfers < old.transfers ||
      (cur.transfers === old.transfers && cur.steps < old.steps)
    ) {
      targetKey = key;
    }
  }
  if (!targetKey) return [];

  const nodePath = [];
  let cursor = targetKey;
  while (cursor) {
    const [node] = cursor.split("|");
    nodePath.push(node);
    cursor = parent[cursor] || "";
  }
  return nodePath.reverse();
}

function estimateMinutes(totalDistanceMeters, stationCount) {
  const speedMetersPerMin = 600;
  const runMinutes = totalDistanceMeters / speedMetersPerMin;
  const dwellMinutes = Math.max(stationCount - 1, 0) * 0.5;
  return Math.max(1, Math.round(runMinutes + dwellMinutes));
}

function queryRoute(origin, destination, options = {}) {
  const graph = loadGraph();
  const safeOrigin = normalizeName(origin);
  const safeDestination = normalizeName(destination);
  const algorithm = String(options.algorithm || "astar").toLowerCase();

  const originId = findStationIdByName(graph, safeOrigin);
  const destinationId = findStationIdByName(graph, safeDestination);

  if (!originId || !destinationId) {
    return {
      origin: safeOrigin,
      destination: safeDestination,
      generatedAt: new Date().toISOString(),
      error: "station not found",
      routes: []
    };
  }

  const nodePath =
    algorithm === "bfs" || algorithm === "min_transfer"
      ? minTransferRoute(graph, originId, destinationId)
      : aStarRoute(graph, originId, destinationId);

  if (nodePath.length === 0) {
    return {
      origin: safeOrigin,
      destination: safeDestination,
      generatedAt: new Date().toISOString(),
      error: "route not found",
      routes: []
    };
  }

  const stations = buildPathStations(graph, nodePath);
  let totalDistance = 0;
  for (let i = 0; i < nodePath.length - 1; i += 1) {
    const fromId = nodePath[i];
    const toId = nodePath[i + 1];
    const edge = (graph.adjacency[fromId] || []).find((item) => item.to === toId);
    totalDistance += edge ? edge.distance : 0;
  }
  const { transfers, lineSequence } = calcTransfers(graph, nodePath);

  return {
    origin: safeOrigin,
    destination: safeDestination,
    generatedAt: new Date().toISOString(),
    algorithm,
    routes: [
      {
        routeId: "route_1",
        title: `${safeOrigin} -> ${safeDestination}`,
        duration: estimateMinutes(totalDistance, stations.length),
        distanceMeters: Math.round(totalDistance),
        transferCount: transfers,
        lineSequence: Array.from(new Set(lineSequence)),
        stations
      }
    ]
  };
}

module.exports = {
  queryRoute
};
